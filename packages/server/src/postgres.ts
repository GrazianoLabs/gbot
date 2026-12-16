// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Postgres storage: pi-durable's SQL storage on a Postgres database instead of a SQLite file. pi-durable's
// `SqliteStorage` talks to a small async database facade; this module implements that facade over one `pg` connection
// and translates the few SQLite-only bits of its SQL (STRICT tables, json_valid checks, INSERT OR IGNORE, `?`
// placeholders, 64-bit integers, and the rows its commits pass as one JSON array read through `json_each(?)`). Each agent lives in its own Postgres schema, and a session advisory lock keeps a
// second process from opening the same agent. See "Postgres storage" in docs/PROGRAMMERS_MANUAL.md.
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import type { Storage } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import pg from "pg";
import { registerDatabase } from "./database.ts";

export interface PostgresStorageOptions {
	/** A `postgres://` connection string, such as `process.env.GBOT_DATABASE_URL`. */
	readonly url: string;
	/** The Postgres schema the agent's tables live in, created if missing: lowercase letters, digits, underscores. */
	readonly schema: string;
}

const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;
const INT8 = 20;

/** The Postgres schema of an agent: `<prefix>_<name>` (default prefix `gbot`), with dashes as underscores. */
export function agentSchema(agent: string, prefix = "gbot"): string {
	return `${prefix}_${agent.replaceAll("-", "_")}`;
}

/**
 * Open (or create) an agent's storage in a Postgres schema. Fails at once if another process holds the agent: one
 * process owns a storage, as with SQLite.
 */
export async function openPostgres(options: PostgresStorageOptions): Promise<Storage> {
	if (!SCHEMA.test(options.schema)) {
		throw new TypeError(`postgres: schema "${options.schema}" must be lowercase letters, digits and underscores`);
	}
	const database = await PostgresDatabase.connect(options);
	try {
		const storage = await SqliteStorage.open(database);
		registerDatabase(storage, database, "postgres");
		return storage;
	} catch (error) {
		await database.close().catch(() => undefined);
		throw error;
	}
}

/** pi-durable's SQL database facade over one Postgres connection. */
export class PostgresDatabase implements SqliteDatabase {
	readonly #client: pg.Client;
	/** Operations run one at a time, and a transaction holds the connection until it ends. */
	#queue: Promise<unknown> = Promise.resolve();
	#closed = false;
	/** Set when the connection breaks: every later operation fails with it, and the server should restart. */
	#broken: Error | undefined;

	private constructor(client: pg.Client) {
		this.#client = client;
		client.on("error", (error) => {
			this.#broken = error;
		});
	}

	static async connect(options: PostgresStorageOptions): Promise<PostgresDatabase> {
		const client = new pg.Client({
			connectionString: options.url,
			// 64-bit integers come back as numbers while they fit, as node:sqlite returns them.
			types: {
				getTypeParser: ((oid: number, format?: "text" | "binary") =>
					oid === INT8
						? (value: string) => {
								const big = BigInt(value);
								return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)
									? Number(big)
									: big;
							}
						: (pg.types.getTypeParser as (oid: number, format?: string) => unknown)(
								oid,
								format,
							)) as typeof pg.types.getTypeParser,
			},
		});
		// Until the database owns it, a lost connection is a failed open, not a crash.
		const early = (_error: Error) => undefined;
		client.on("error", early);
		await client.connect();
		try {
			const schema = options.schema;
			const locked = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [
				`gbot:${schema}`,
			]);
			if (locked.rows[0]?.locked !== true) {
				throw new Error(`postgres: another process holds the storage in schema ${schema}`);
			}
			await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
			await client.query(`SET search_path TO "${schema}"`);
		} catch (error) {
			await client.end().catch(() => undefined);
			throw error;
		}
		const database = new PostgresDatabase(client);
		client.off("error", early);
		return database;
	}

	exec(sql: string): Promise<void> {
		return this.#serial(() => exec(this.#client, sql));
	}

	run(sql: string, ...params: SqliteValue[]): Promise<void> {
		return this.#serial(async () => {
			await query(this.#client, sql, params);
		});
	}

	runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
		return this.#serial(() => count(this.#client, sql, params));
	}

	get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
		return this.#serial(async () => (await query<T>(this.#client, sql, params))[0]);
	}

	all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
		return this.#serial(() => query<T>(this.#client, sql, params));
	}

	transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
		return this.#serial(async () => {
			const client = this.#client;
			let open = true;
			const guard = () => {
				if (!open) throw new Error("postgres: the transaction has ended");
			};
			const handle: SqliteExecutor = {
				exec: async (sql) => {
					guard();
					await exec(client, sql);
				},
				run: async (sql, ...params) => {
					guard();
					await query(client, sql, params);
				},
				runCounted: async (sql, ...params) => {
					guard();
					return await count(client, sql, params);
				},
				get: async <R extends object>(sql: string, ...params: SqliteValue[]) => {
					guard();
					return (await query<R>(client, sql, params))[0];
				},
				all: async <R extends object>(sql: string, ...params: SqliteValue[]) => {
					guard();
					return await query<R>(client, sql, params);
				},
			};
			await client.query("BEGIN");
			try {
				const result = await callback(handle);
				open = false;
				await client.query("COMMIT");
				return result;
			} catch (error) {
				open = false;
				try {
					await client.query("ROLLBACK");
				} catch (rollback) {
					throw new AggregateError([error, rollback], "postgres: the transaction failed and could not roll back");
				}
				throw error;
			}
		});
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await this.#queue.catch(() => undefined);
		// Ending the session releases the advisory lock.
		await this.#client.end();
	}

	#serial<T>(work: () => Promise<T>): Promise<T> {
		if (this.#closed) return Promise.reject(new Error("postgres: the database is closed"));
		if (this.#broken !== undefined) {
			return Promise.reject(new Error("postgres: the connection was lost", { cause: this.#broken }));
		}
		const next = this.#queue.then(work, work);
		this.#queue = next.catch(() => undefined);
		return next;
	}
}

async function exec(client: pg.Client, sql: string): Promise<void> {
	await client.query(translate(sql));
}

async function query<T>(client: pg.Client, sql: string, params: readonly SqliteValue[]): Promise<T[]> {
	const rows: T[] = [];
	for (const statement of expand(sql, params)) {
		rows.push(...((await client.query(translate(statement.sql), values(statement.params))).rows as T[]));
	}
	return rows;
}

/** The rows a statement changed. */
async function count(client: pg.Client, sql: string, params: readonly SqliteValue[]): Promise<number> {
	let changed = 0;
	for (const statement of expand(sql, params)) {
		changed += (await client.query(translate(statement.sql), values(statement.params))).rowCount ?? 0;
	}
	return changed;
}

function values(params: readonly unknown[]): unknown[] {
	return params.map((value) =>
		typeof value === "bigint" ? value.toString() : value instanceof Uint8Array ? Buffer.from(value) : value,
	);
}

interface Statement {
	readonly sql: string;
	readonly params: readonly unknown[];
}

/** Postgres binds at most 65,535 parameters in one statement. */
const MAX_PARAMETERS = 30_000;

/**
 * pi-durable's commits pass many rows as one JSON array parameter read through SQLite's `json_each(?)` (and
 * `json_extract(item.value, '$[i]')` for a row's cells). Postgres gets the same rows as bound parameters instead: an
 * `INSERT ... SELECT ... FROM json_each(?)` becomes multi-row `VALUES`, `IN (SELECT value FROM json_each(?))` becomes
 * `= ANY(?)`, and `json_each(?) AS alias` a `VALUES` list with one column per cell. No statement for an empty array.
 */
export function expand(sql: string, params: readonly unknown[]): Statement[] {
	if (!sql.includes("json_each(?)")) return [{ sql, params }];
	if (params.length !== 1 || typeof params[0] !== "string") {
		throw new Error(`postgres: json_each(?) needs one JSON array parameter: ${sql}`);
	}
	const items = JSON.parse(params[0]) as unknown[];
	if (!Array.isArray(items)) throw new Error("postgres: json_each(?) needs a JSON array");
	if (items.length === 0) return [];

	const insert =
		/^\s*INSERT INTO (\S+) \(([^)]*)\) SELECT [\s\S]*? FROM json_each\(\?\) AS item WHERE true([\s\S]*)$/.exec(sql);
	if (insert !== null) {
		const [, table, columns, conflict] = insert as unknown as [string, string, string, string];
		const width = columns.split(",").length;
		const row = `(${new Array(width).fill("?").join(", ")})`;
		const size = Math.max(1, Math.floor(MAX_PARAMETERS / width));
		const statements: Statement[] = [];
		for (let start = 0; start < items.length; start += size) {
			const chunk = items.slice(start, start + size) as unknown[][];
			statements.push({
				sql: `INSERT INTO ${table} (${columns}) VALUES ${chunk.map(() => row).join(", ")}${conflict}`,
				params: chunk.flatMap((cells) => cells.map(cell)),
			});
		}
		return statements;
	}

	const member = "IN (SELECT value FROM json_each(?))";
	if (sql.includes(member)) return [{ sql: sql.replace(member, "= ANY(?)"), params: [items.map(cell)] }];

	const aliased = /json_each\(\?\) AS (\w+)/.exec(sql);
	if (aliased !== null) {
		const alias = aliased[1] as string;
		const extract = new RegExp(`json_extract\\(${alias}\\.value, '\\$\\[(\\d+)\\]'\\)`, "g");
		const rows = items.map((item) => (Array.isArray(item) ? item : [item]));
		const width = Math.max(...rows.map((cells) => cells.length));
		const names = width === 1 && !extract.test(sql) ? ["value"] : rows[0]?.map((_, index) => `c${index}`);
		extract.lastIndex = 0;
		const list = rows.map((cells) => `(${cells.map(typed).join(", ")})`).join(", ");
		return [
			{
				sql: sql
					.replace(aliased[0], `(VALUES ${list}) AS ${alias}(${(names ?? []).join(", ")})`)
					.replace(extract, (_, index: string) => `${alias}.c${index}`),
				params: rows.flatMap((cells) => cells.map(cell)),
			},
		];
	}
	throw new Error(`postgres: no translation for json_each(?) in: ${sql}`);
}

/** A JSON cell as a bound value: objects and arrays as their JSON text. */
function cell(value: unknown): unknown {
	return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
}

/** A placeholder typed by its value, since a `VALUES` list in `FROM` has no column to infer it from. */
function typed(value: unknown): string {
	if (typeof value === "number") return Number.isInteger(value) ? "?::bigint" : "?::double precision";
	if (typeof value === "boolean") return "?::boolean";
	if (value === null) return "?";
	return "?::text";
}

const translated = new Map<string, string>();

/** SQLite's SQL as Postgres reads it. Only what pi-durable's storage uses. */
export function translate(sql: string): string {
	const cached = translated.get(sql);
	if (cached !== undefined) return cached;
	let result = sql
		// Typed columns are enforced by Postgres anyway.
		.replace(/\)\s*STRICT\b/g, ")")
		// JSON is stored as text; pi-durable writes only what it encoded.
		.replace(/\s*CHECK\s*\(\s*json_valid\(\w+\)\s*\)/g, "")
		// IDs and sequences go past 32 bits.
		.replace(/\bINTEGER\b/g, "BIGINT");
	const ignore = /^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i;
	if (ignore.test(result)) result = `${result.replace(ignore, "INSERT INTO")} ON CONFLICT DO NOTHING`;
	let index = 0;
	result = result.replace(/\?/g, () => `$${++index}`);
	translated.set(sql, result);
	return result;
}
