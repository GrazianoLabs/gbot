// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Erasure: remove one user's conversation from an agent's storage, on request or after it has been idle for a set
// number of days. pi-durable keeps every entry and has no delete, so the rows are removed beneath it, in the SQL
// database gbot opened for the agent, after the conversation is stopped and the user has been given a new, empty one.
// See "Erasure and retention" in docs/PROGRAMMERS_MANUAL.md.
import { rm, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { apply } from "@earendil-works/chord/delta";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";
import type { Storage, TaskId } from "@earendil-works/pi-durable";
import type { AgentHost } from "./agent-host.ts";
import { ApprovalsDoc } from "./approvals.ts";
import type { AuditActor } from "./audit.ts";
import { outputId } from "./compaction.ts";
import { databaseOf, erasable, type StorageDatabase } from "./database.ts";
import { FeedbackDoc } from "./feedback.ts";
import { MessageLogDoc } from "./router.ts";
import { SentDoc } from "./send-email.ts";
import type { User, UserConversations, UserRouters } from "./users.ts";

/** When users' conversations are erased without being asked. */
export interface RetentionSettings {
	/**
	 * Erase a user's conversation once nothing has been said in it for this many days. The user stays, and their next
	 * message starts a new conversation. The first owner's conversation, the agent's root, is never erased.
	 */
	readonly idleDays: number;
	/** How often to look, in minutes. Default 60. */
	readonly everyMinutes?: number;
}

/** What one erasure removed, in numbers: nothing of what was erased. */
export interface ErasureReport {
	readonly user: string;
	/** `removed`: the user was removed, and their conversation with them. */
	readonly reason: "request" | "retention" | "recovery" | "removed";
	readonly at: string;
	readonly erased: {
		/** The user's conversation, and those of the helpers it started. */
		readonly conversations: number;
		readonly entries: number;
		readonly tasks: number;
		readonly submissions: number;
		readonly documents: number;
		/** Records of the conversation kept elsewhere: logged messages, approval requests, feedback, sent emails. */
		readonly records: number;
		/** Files: tool output that was offloaded, and working directories on a local computer. */
		readonly files: number;
	};
	/** What may still hold something of the user, because gbot does not erase it. */
	readonly kept: readonly string[];
}

export class UnknownUser extends Error {
	constructor(name: string) {
		super(`no user ${name}`);
		this.name = "UnknownUser";
	}
}

/** An erasure that cannot be done as asked, such as the first owner's or one on a storage gbot did not open. */
export class ErasureRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ErasureRefused";
	}
}

export function validateRetention(retention: RetentionSettings, where: string): void {
	if (retention === null || typeof retention !== "object") {
		throw new TypeError(`${where}: \`retention\` must be an object`);
	}
	if (!(typeof retention.idleDays === "number" && Number.isFinite(retention.idleDays) && retention.idleDays > 0)) {
		throw new TypeError(`${where}: \`retention.idleDays\` must be a positive number of days`);
	}
	const every = retention.everyMinutes;
	if (every !== undefined && !(typeof every === "number" && Number.isFinite(every) && every > 0)) {
		throw new TypeError(`${where}: \`retention.everyMinutes\` must be a positive number of minutes`);
	}
}

export interface ErasureOptions {
	readonly host: AgentHost;
	/** The storage the host was opened on. */
	readonly storage: Storage;
	readonly users: UserConversations;
	readonly router: UserRouters;
	/** Where offloaded tool output is kept (`<storage>/outputs/<agent>`), when the agent offloads. */
	readonly outputs?: string;
	/**
	 * The directories that hold a user's working directories, one for each conversation, when the agent's computer is
	 * local: the working directories of the erased conversations are removed from them.
	 */
	readonly computerRoots?: (user: string) => readonly string[];
	/** What gbot does not erase for this agent, as the report's `kept`. */
	readonly kept?: readonly string[];
	readonly retention?: RetentionSettings;
	/** The clock retention reads, as the agent's Harness has it. Default `Date.now`. */
	readonly now?: () => number;
	readonly onLog?: (line: string) => void;
}

const DAY_MS = 24 * 3_600_000;

/**
 * Erasure for one agent with `users`. `erase(user)` stops the user's conversation, gives them a new one, and removes
 * the old one and what gbot recorded about it. `recover()` finishes an erasure a crash cut off, and `start()` erases,
 * with `retention`, conversations that have been idle too long.
 */
export class Erasure {
	private readonly options: ErasureOptions;
	private readonly now: () => number;
	/** One erasure at a time. */
	private queue: Promise<unknown> = Promise.resolve();
	private timer: NodeJS.Timeout | undefined;
	private closed = false;

	constructor(options: ErasureOptions) {
		if (options.retention !== undefined) validateRetention(options.retention, "retention");
		this.options = options;
		this.now = options.now ?? Date.now;
	}

	/** Whether this agent's storage can be erased from. */
	get available(): boolean {
		return erasable(this.options.storage);
	}

	/**
	 * Erase a user's conversation. Messages of theirs that are being answered end `unanswered`, and new ones are
	 * refused until it is done. Resolves once the rows are gone from the database.
	 */
	erase(
		name: string,
		reason: ErasureReport["reason"] = "request",
		/** Who asked, for the audit trail. Default `retention` for retention, else `program`. */
		by: AuditActor = { actor: reason === "retention" ? "retention" : "program" },
	): Promise<ErasureReport> {
		return this.serial(() => this.eraseNow(name, reason, by));
	}

	/**
	 * Remove a user who was made while the server runs, and erase their conversation: the settings and the
	 * conversation's place go in one commit, then the rows. Resolves once the rows are gone from the database.
	 */
	remove(name: string, by: AuditActor = { actor: "program" }): Promise<ErasureReport> {
		return this.serial(() => this.removeNow(name, by));
	}

	/** Finish erasures the last process was cut off in. Call it before the agent takes messages. */
	async recover(): Promise<void> {
		if (!this.available) return;
		await this.serial(() => this.recoverNow());
	}

	/** Look for idle conversations now and every `retention.everyMinutes`. Does nothing without `retention`. */
	start(): void {
		const retention = this.options.retention;
		if (retention === undefined || !this.available || this.timer !== undefined || this.closed) return;
		const sweep = () => {
			void this.sweep().catch((error: unknown) => this.log(`retention failed: ${message(error)}`));
		};
		sweep();
		this.timer = setInterval(sweep, (retention.everyMinutes ?? 60) * 60_000);
		this.timer.unref();
	}

	/** Erase every conversation that has been idle for `retention.idleDays`. Resolves with what was erased. */
	async sweep(): Promise<ErasureReport[]> {
		const retention = this.options.retention;
		if (retention === undefined || this.closed) return [];
		const before = this.now() - retention.idleDays * DAY_MS;
		const reports: ErasureReport[] = [];
		const { users } = this.options;
		for (const user of users.users.list) {
			if (user === users.users.primary || this.closed) continue;
			const last = await lastActivity(users.conversation(user.name));
			if (last === undefined || last >= before) continue;
			reports.push(await this.erase(user.name, "retention"));
		}
		return reports;
	}

	/** Stop looking for idle conversations, and wait for an erasure that is under way. */
	async close(): Promise<void> {
		this.closed = true;
		if (this.timer !== undefined) clearInterval(this.timer);
		await this.queue.catch(() => undefined);
	}

	private serial<T>(work: () => Promise<T>): Promise<T> {
		const next = this.queue.then(work, work);
		this.queue = next.catch(() => undefined);
		return next;
	}

	private async eraseNow(name: string, reason: ErasureReport["reason"], by: AuditActor): Promise<ErasureReport> {
		const { users, router } = this.options;
		const user = users.users.get(name);
		if (user === undefined) throw new UnknownUser(name);
		if (user === users.users.primary) {
			throw new ErasureRefused(
				`${name} is the first owner: their conversation is the agent's root, where its routines run, and is not erased`,
			);
		}
		if (!this.available) {
			throw new ErasureRefused("this storage cannot be erased from: use the SQLite or Postgres storage gbot opens");
		}
		users.block(name, true);
		try {
			// What the router still holds goes to the conversation first, so that nothing arrives after it is stopped.
			await router.router(name).drain();
			const context = BACKGROUND_CONTEXT;
			await users.conversation(name).abort(context, { background: true });
			// The trail says an erasure began in the commit that makes it certain to finish, also after a crash.
			const { old, fresh } = await users.replace(name, context, (tx, conversation) =>
				this.options.host.audit.record(tx, {
					type: "conversation.erasure_started",
					...by,
					data: { user: name, reason, conversation: Number(conversation.id) },
				}),
			);
			router.router(name).rebind(fresh);
			router.forget(name);
			return await this.finish(user, [Number(old.id)], reason, by, context);
		} finally {
			users.block(name, false);
		}
	}

	private async removeNow(name: string, by: AuditActor): Promise<ErasureReport> {
		const { users, router } = this.options;
		const user = users.users.get(name);
		if (user === undefined) throw new UnknownUser(name);
		if (user.source !== "api") {
			throw new ErasureRefused(`${name} is a user of the config file: remove them there, and restart`);
		}
		if (!this.available) {
			throw new ErasureRefused("this storage cannot be erased from: use the SQLite or Postgres storage gbot opens");
		}
		users.block(name, true);
		try {
			await router.router(name).drain();
			const context = BACKGROUND_CONTEXT;
			await users.conversation(name).abort(context, { background: true });
			// The user is gone in the commit that makes the erasure of their conversation certain to finish.
			const old = await users.remove(name, context, (tx, conversation) =>
				this.options.host.audit.record(tx, {
					type: "user.removed",
					...by,
					data: { user: name, role: user.role, conversation: Number(conversation.id) },
				}),
			);
			await router.remove(name);
			return await this.finish(user, [Number(old.id)], "removed", by, context);
		} finally {
			users.block(name, false);
		}
	}

	/** Remove conversations that are recorded as being erased: the second half of an erasure, and all of a recovery. */
	private async recoverNow(): Promise<void> {
		const pending = await this.options.users.erasing();
		for (const [name, ids] of Object.entries(pending)) {
			if (ids.length === 0) continue;
			const user = this.options.users.users.get(name) ?? { name, email: [], telegram: [] };
			await this.finish(user, ids, "recovery", { actor: "recovery" }, BACKGROUND_CONTEXT);
		}
	}

	private async finish(
		user: Pick<User, "name" | "email" | "telegram">,
		roots: readonly number[],
		reason: ErasureReport["reason"],
		by: AuditActor,
		context: Context,
	): Promise<ErasureReport> {
		const { host, users } = this.options;
		const erased = await removeConversations(
			host,
			this.options.storage,
			roots,
			{
				mine: (input) => deliveryOf(input, user),
				user: user.name,
				...(this.options.outputs === undefined ? {} : { outputs: this.options.outputs }),
				dirs: this.options.computerRoots?.(user.name) ?? [],
				onLog: (line) => this.log(line),
			},
			context,
		);
		const report: ErasureReport = {
			user: user.name,
			reason,
			at: new Date(this.now()).toISOString(),
			erased,
			kept: [...(this.options.kept ?? [])],
		};
		// What was removed, in numbers, in the commit that marks the erasure done.
		await users.erased(user.name, roots, context, (tx) =>
			host.audit.record(tx, {
				type: "conversation.erased",
				...by,
				data: { user: user.name, reason, conversations: [...roots], erased: report.erased, kept: [...report.kept] },
			}),
		);
		this.log(
			`erased ${user.name}'s conversation (${reason}): ${erased.entries} entries, ${erased.tasks} tasks, ` +
				`${erased.conversations} conversation(s), ${erased.records} record(s), ${erased.files} file(s)`,
		);
		return report;
	}

	private log(line: string): void {
		this.options.onLog?.(`erasure: ${line}`);
	}
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** When something was last said in a conversation, in epoch milliseconds; `undefined` for an empty one. */
async function lastActivity(conversation: { entries: AgentHost["root"]["entries"] }): Promise<number | undefined> {
	const page = await conversation.entries({ order: "descending" }, 50, undefined, BACKGROUND_CONTEXT);
	for (const entry of page.items) {
		const timestamp = (entry.model?.[0] as { timestamp?: unknown } | undefined)?.timestamp;
		if (typeof timestamp === "number") return timestamp;
	}
	return undefined;
}

const DELIVERY = "gbot.delivery";
/** pi-durable's tables, by its default names: gbot opens its storages without a prefix. */
const TABLES = ["entries", "submissions", "tasks", "documents", "document_revisions", "conversations"] as const;

export type DeliveryLike = {
	readonly submissionId?: unknown;
	readonly target?: unknown;
	readonly submissions?: ReadonlySet<number>;
};

/** Whether a delivery carries something of the user: an answer to one of their inputs, or a message to their address. */
function deliveryOf(input: DeliveryLike, user: Pick<User, "email" | "telegram">): boolean {
	if (typeof input.submissionId === "number" && input.submissions?.has(input.submissionId) === true) return true;
	const target = (input.target ?? {}) as { to?: unknown; chatId?: unknown };
	if (typeof target.to === "string" && user.email.includes(target.to.trim().toLowerCase())) return true;
	return typeof target.chatId === "number" && user.telegram.includes(target.chatId);
}

/** What is to be removed, by ID. */
interface Survey {
	/** The conversations, with those their tasks own and those forked from them. */
	readonly conversations: number[];
	/** Their tasks, and finished deliveries of their answers, which live in the root conversation. */
	readonly tasks: number[];
	readonly submissions: ReadonlySet<number>;
	readonly entries: number[];
}

/** What `removeConversations` is told about the conversations it removes. */
export interface RemoveOptions {
	/** Whether a delivery carries something of theirs. Default: an answer to one of their inputs. */
	readonly mine?: (input: DeliveryLike) => boolean;
	/** The user they were, whose approval requests go too. */
	readonly user?: string;
	/** Where offloaded tool output is kept. */
	readonly outputs?: string;
	/** Directories that hold a working directory for each conversation, to be removed. */
	readonly dirs?: readonly string[];
	readonly onLog?: (line: string) => void;
}

/**
 * Remove conversations from an agent's storage: their rows, those of the helpers they started, finished deliveries
 * of their answers, and what gbot recorded about them (logged messages, approval requests, feedback, sent emails,
 * offloaded tool output). The conversations must be stopped and no longer anyone's. The storage must be `erasable`.
 */
export async function removeConversations(
	host: AgentHost,
	storage: Storage,
	roots: readonly number[],
	options: RemoveOptions = {},
	context: Context = BACKGROUND_CONTEXT,
): Promise<ErasureReport["erased"]> {
	const { database, engine } = databaseOf(storage) as StorageDatabase;
	const mine =
		options.mine ??
		((input: DeliveryLike) =>
			typeof input.submissionId === "number" && input.submissions?.has(input.submissionId) === true);
	// The answers on their way: sent or given up before their records are removed.
	const before = await survey(database, roots, mine);
	const live = (await host.harness.inspect(context)).tasks.filter(
		({ record }) =>
			record.kind === DELIVERY && mine({ ...(record.input as object), submissions: before.submissions }),
	);
	for (const { record } of live) {
		await host.harness.abortTask(record.id, context);
		await host.harness.waitForTask(record.id as TaskId, context);
	}
	const found = live.length === 0 ? before : await survey(database, roots, mine);
	const records = await forget(host, options.user, found, context);
	const erased = await purge(database, found);
	if (engine === "sqlite") {
		// Deleted rows were zeroed in the database file (secure_delete); the write-ahead log still has their pages.
		await database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	} else {
		// Postgres keeps a deleted row in its files until VACUUM frees the space, and on disk until it is overwritten.
		for (const table of TABLES) {
			await database.exec(`VACUUM ${table}`).catch((error: unknown) => {
				options.onLog?.(`could not vacuum ${table}: ${message(error)}`);
			});
		}
	}
	const files = await removeFiles(found, options.outputs, options.dirs ?? []);
	return { ...erased, records, files };
}

/** Remove what gbot recorded about the conversations in its own documents. Returns how many records went. */
async function forget(host: AgentHost, name: string | undefined, found: Survey, context: Context): Promise<number> {
	const conversations = new Set(found.conversations.map(String));
	const tasks = new Set(found.tasks.map(String));
	const entries = new Set(found.entries);
	return await host.root.commit(async (tx) => {
		let removed = 0;
		const log = await tx.doc(MessageLogDoc);
		const messages = new Set<string>();
		for (const id of Object.keys(log.conversations)) {
			if (!conversations.has(id)) continue;
			for (const message of Object.keys(log.conversations[id] ?? {})) messages.add(message);
			delete log.conversations[id];
		}
		removed += messages.size;
		const approvals = await tx.doc(ApprovalsDoc);
		const codes = new Set<string>();
		for (const [code, request] of Object.entries(approvals.requests)) {
			const task = Object.entries(approvals.tasks).find(([, each]) => each === code)?.[0];
			if (!(name !== undefined && request.user === name) && !(task !== undefined && tasks.has(task))) continue;
			codes.add(code);
			delete approvals.requests[code];
		}
		for (const [task, code] of Object.entries(approvals.tasks)) {
			if (codes.has(code) || tasks.has(task)) delete approvals.tasks[task];
		}
		removed += codes.size;
		const feedback = await tx.doc(FeedbackDoc);
		for (const [key, turn] of Object.entries(feedback.turns)) {
			const ref = turn.ref as { message?: string; entry?: number };
			const theirs =
				(ref.message !== undefined && messages.has(ref.message)) ||
				(ref.entry !== undefined && entries.has(ref.entry));
			if (!theirs) continue;
			delete feedback.turns[key];
			removed++;
		}
		const sent = await tx.doc(SentDoc);
		for (const task of Object.keys(sent.emails)) {
			if (!tasks.has(task)) continue;
			delete sent.emails[task];
			removed++;
		}
		return removed;
	}, context);
}

async function removeFiles(found: Survey, outputs: string | undefined, dirs: readonly string[]): Promise<number> {
	let removed = 0;
	if (outputs !== undefined) {
		for (const task of found.tasks) {
			const gone = await unlink(join(outputs, `${outputId(String(task))}.txt`)).then(
				() => true,
				() => false,
			);
			if (gone) removed++;
		}
	}
	for (const each of dirs) {
		const root = resolve(each);
		for (const id of found.conversations) {
			const dir = join(root, String(id));
			// Only ever the directory of one conversation, inside the computer's own.
			if (!dir.startsWith(root + sep)) continue;
			const gone = await rm(dir, { recursive: true }).then(
				() => true,
				() => false,
			);
			if (gone) removed++;
		}
	}
	return removed;
}

/** Numbers as a SQL list. IDs come from the database, and are checked to be integers before they go back into SQL. */
function list(ids: readonly number[]): string {
	for (const id of ids)
		if (!Number.isSafeInteger(id)) throw new TypeError(`erasure: ${String(id)} is not a record ID`);
	return ids.join(", ");
}

function chunks(ids: readonly number[], size = 500): number[][] {
	const out: number[][] = [];
	for (let start = 0; start < ids.length; start += size) out.push(ids.slice(start, start + size));
	return out;
}

async function ids(executor: SqliteExecutor, table: string, column: string, values: readonly number[]) {
	const found: number[] = [];
	for (const chunk of chunks(values)) {
		const rows = await executor.all<{ id: number }>(`SELECT id FROM ${table} WHERE ${column} IN (${list(chunk)})`);
		found.push(...rows.map((row) => Number(row.id)));
	}
	return found;
}

/** Find everything that belongs to the conversations `roots`. Reads only. */
async function survey(
	database: SqliteDatabase,
	roots: readonly number[],
	delivery: (input: DeliveryLike) => boolean,
): Promise<Survey> {
	return await database.transaction(async (tx) => {
		const all = await tx.all<{ id: number; owner_conversation_id: number | null; record: string }>(
			"SELECT id, owner_conversation_id, record FROM conversations",
		);
		const known = new Set(all.map((row) => Number(row.id)));
		const conversations = new Set(roots.filter((id) => known.has(id)));
		for (let grew = true; grew; ) {
			grew = false;
			for (const row of all) {
				const id = Number(row.id);
				if (conversations.has(id)) continue;
				const parent = (JSON.parse(row.record) as { parent?: { conversationId?: number } }).parent?.conversationId;
				const owner = row.owner_conversation_id === null ? undefined : Number(row.owner_conversation_id);
				if (
					(owner !== undefined && conversations.has(owner)) ||
					(parent !== undefined && conversations.has(parent))
				) {
					conversations.add(id);
					grew = true;
				}
			}
		}
		const found = [...conversations];
		const tasks = await ids(tx, "tasks", "conversation_id", found);
		const submissions = new Set(await ids(tx, "submissions", "conversation_id", found));
		const entries = await ids(tx, "entries", "conversation_id", found);
		const deliveries = await tx.all<{ id: number; record: string }>(
			"SELECT id, record FROM tasks WHERE kind = ? AND status = ?",
			DELIVERY,
			"terminal",
		);
		const own = new Set(tasks);
		for (const row of deliveries) {
			const input = (JSON.parse(row.record) as { input?: object }).input ?? {};
			if (!own.has(Number(row.id)) && delivery({ ...input, submissions })) tasks.push(Number(row.id));
		}
		return { conversations: found, tasks, submissions, entries };
	});
}

/**
 * Remove the surveyed rows in one transaction, and rewrite gbot's session documents as one revision each, so that no
 * older revision keeps what a later one removed.
 */
async function purge(
	database: SqliteDatabase,
	found: Survey,
): Promise<Omit<ErasureReport["erased"], "records" | "files">> {
	return await database.transaction(async (tx) => {
		let documents = 0;
		const owned = async (scope: string, owners: readonly number[]) => {
			for (const chunk of chunks(owners)) {
				const where = `scope_kind = '${scope}' AND owner_id IN (${list(chunk)})`;
				const rows = await tx.all<{ id: number }>(`SELECT id FROM documents WHERE ${where}`);
				documents += rows.length;
				for (const part of chunks(rows.map((row) => Number(row.id)))) {
					await tx.run(`DELETE FROM document_revisions WHERE document_id IN (${list(part)})`);
				}
				await tx.run(`DELETE FROM documents WHERE ${where}`);
			}
		};
		await owned("conversation", found.conversations);
		await owned("task", found.tasks);
		for (const chunk of chunks(found.conversations)) {
			const these = list(chunk);
			await tx.run(`DELETE FROM entries WHERE conversation_id IN (${these})`);
			await tx.run(`DELETE FROM submissions WHERE conversation_id IN (${these})`);
			await tx.run(`DELETE FROM conversations WHERE id IN (${these})`);
		}
		for (const chunk of chunks(found.tasks)) await tx.run(`DELETE FROM tasks WHERE id IN (${list(chunk)})`);
		await squash(tx);
		return {
			conversations: found.conversations.length,
			entries: found.entries.length,
			tasks: found.tasks.length,
			submissions: found.submissions.size,
			documents,
		};
	});
}

/**
 * Replace the revisions of every session document by its current value alone. A document is stored as a base and the
 * changes since; a change that removed a record sits next to the earlier one that added it until the next base.
 */
async function squash(tx: SqliteExecutor): Promise<void> {
	const documents = await tx.all<{ id: number }>("SELECT id FROM documents WHERE scope_kind = 'session'");
	for (const { id } of documents) {
		const revisions = await tx.all<{ seq: number; kind: string; version: number; content: string }>(
			"SELECT seq, kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq",
			id,
		);
		const base = revisions.findLastIndex((revision) => revision.kind === "base");
		const last = revisions.at(-1);
		// One revision, or none to rebuild from: nothing older to drop.
		if (base < 0 || last === undefined || revisions.length === 1) continue;
		const start = revisions[base] as (typeof revisions)[number];
		let value = JSON.parse(start.content);
		for (const revision of revisions.slice(base + 1)) value = apply(value, JSON.parse(revision.content));
		await tx.run("DELETE FROM document_revisions WHERE document_id = ?", id);
		await tx.run(
			"INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, ?, ?, ?)",
			id,
			last.seq,
			"base",
			start.version,
			JSON.stringify(value),
		);
	}
}
