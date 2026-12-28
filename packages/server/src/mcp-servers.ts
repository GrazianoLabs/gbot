// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// MCP servers the owner adds and removes while the agent runs, through the API, the dashboard or a command such as
// `ergo mcp`, kept in the agent's storage next to the servers its config names. The list is a JSON file in the format
// Claude Code and Claude Desktop use (`{ "mcpServers": { <name>: { url | command, ... } } }`), so a server's documented
// entry can be pasted as is. Header and environment values are secrets: each is kept encrypted under GBOT_SECRET_KEY
// and the list holds only a `${MCP_<SERVER>_<NAME>}` reference to it. The file also lists the servers the owner switched
// off (`"disabled": [<name>, ...]`), of the config's or its own, which keep their settings and sign-ins meanwhile. See
// "Adding servers while the agent runs" in docs/PROGRAMMERS_MANUAL.md.
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type McpServerSettings, validateServer } from "./mcp.ts";
import type { McpOAuthSettings } from "./mcp-oauth.ts";
import { seal, secretKey, unseal } from "./mcp-oauth.ts";

/** One server as the list keeps it, and as the API takes it. */
export interface McpServerEntry {
	/**
	 * Claude Code's transport: `"http"` (or `"streamable-http"`) for `url`, `"stdio"` for `command`. Optional: `url` or
	 * `command` says which. `"sse"` (the old transport) is not supported.
	 */
	readonly type?: string;
	readonly url?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
	readonly cwd?: string;
	readonly oauth?: true | McpOAuthSettings;
	readonly tools?: readonly string[];
	readonly approval?: "writes" | "all" | "none";
	readonly timeoutMs?: number;
}

/** A server as `list()` shows it: header and environment values replaced by `secret`. */
export interface McpServerView extends McpServerEntry {
	readonly name: string;
}

export interface ManagedMcpOptions {
	/** The list, such as `<storage>/mcp-servers/<agent>.json`. */
	readonly file: string;
	/** The encrypted secrets, such as `<storage>/mcp-servers/<agent>.secrets.enc`. Default: `file` with `.secrets.enc`. */
	readonly secretsFile?: string;
	/** The encryption key. Default `GBOT_SECRET_KEY`; needed once a value is kept. */
	readonly key?: string;
	/** Where `${NAME}` references that are not secrets are looked up. Default `process.env`. */
	readonly env?: NodeJS.ProcessEnv;
}

/** What the list shows in place of a secret value. */
export const SECRET_SHOWN = "(secret)";

const FIELDS = new Set([
	"type",
	"url",
	"headers",
	"command",
	"args",
	"env",
	"cwd",
	"oauth",
	"tools",
	"approval",
	"timeoutMs",
]);

/** The servers kept in an agent's storage, and their secrets. One process owns the files, as it owns the storage. */
export class ManagedMcp {
	readonly file: string;
	private readonly secretsFile: string;
	private readonly keyValue: string | undefined;
	private readonly env: NodeJS.ProcessEnv;
	private writing: Promise<void> = Promise.resolve();

	constructor(options: ManagedMcpOptions) {
		this.file = options.file;
		this.secretsFile = options.secretsFile ?? `${options.file.replace(/\.json$/, "")}.secrets.enc`;
		this.keyValue = options.key ?? process.env.GBOT_SECRET_KEY;
		this.env = options.env ?? process.env;
	}

	private key(): Buffer {
		const value = this.keyValue;
		if (value === undefined || value.length < 32) {
			throw new McpEntryError(
				"keeping an MCP server's tokens needs an encryption key of at least 32 characters in GBOT_SECRET_KEY " +
					"(openssl rand -hex 32)",
			);
		}
		return secretKey(value);
	}

	/** The file as kept: the servers, references unresolved, and the names switched off. */
	private async document(): Promise<{ entries: Record<string, McpServerEntry>; disabled: string[] }> {
		let text: string;
		try {
			text = await readFile(this.file, "utf8");
		} catch {
			return { entries: {}, disabled: [] };
		}
		const data = JSON.parse(text) as { mcpServers?: Record<string, McpServerEntry>; disabled?: unknown };
		const disabled = Array.isArray(data.disabled)
			? data.disabled.filter((name): name is string => typeof name === "string")
			: [];
		return { entries: { ...data.mcpServers }, disabled };
	}

	/** The servers as kept, references unresolved. */
	async entries(): Promise<Record<string, McpServerEntry>> {
		return (await this.document()).entries;
	}

	/** The servers switched off, the config's or the list's own: they do not start, and keep their settings. */
	async disabled(): Promise<string[]> {
		return (await this.document()).disabled;
	}

	/**
	 * Switch a server off (`enabled` false) or on again, by name: one of the list's or of the config's. Its settings,
	 * secrets and sign-ins stay. Returns whether anything changed.
	 */
	async setEnabled(name: string, enabled: boolean): Promise<boolean> {
		if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new McpEntryError(`no MCP server ${JSON.stringify(name)}`);
		const { entries, disabled } = await this.document();
		const was = disabled.includes(name);
		if (was === !enabled) return false;
		const next = enabled ? disabled.filter((other) => other !== name) : [...disabled, name].sort();
		await this.save(entries, undefined, next);
		return true;
	}

	private async secrets(): Promise<Record<string, string>> {
		if (!existsSync(this.secretsFile)) return {};
		return JSON.parse(unseal(this.key(), await readFile(this.secretsFile), this.secretsFile)) as Record<
			string,
			string
		>;
	}

	/** The servers as list views: what each is, never a secret's value. */
	async list(): Promise<McpServerView[]> {
		const entries = await this.entries();
		return Object.entries(entries).map(([name, entry]) => ({
			name,
			...entry,
			...(entry.headers === undefined ? {} : { headers: masked(entry.headers) }),
			...(entry.env === undefined ? {} : { env: masked(entry.env) }),
		}));
	}

	/**
	 * The servers as gbot runs them, references replaced by their values (a secret, else the environment), and the
	 * servers that could not be, with why.
	 */
	async load(): Promise<{
		servers: Record<string, McpServerSettings>;
		problems: Record<string, string>;
		/** The servers switched off, the config's too: they are not in `servers` nor `problems`. */
		disabled: string[];
	}> {
		const { entries: all, disabled } = await this.document();
		const entries = Object.fromEntries(Object.entries(all).filter(([name]) => !disabled.includes(name)));
		const servers: Record<string, McpServerSettings> = {};
		const problems: Record<string, string> = {};
		if (Object.keys(entries).length === 0) return { servers, problems, disabled };
		let secrets: Record<string, string> = {};
		try {
			secrets = await this.secrets();
		} catch (error) {
			for (const name of Object.keys(entries)) problems[name] = (error as Error).message;
			return { servers, problems, disabled };
		}
		for (const [name, entry] of Object.entries(entries)) {
			try {
				const resolve = (text: string) => expand(text, (variable) => secrets[variable] ?? this.env[variable]);
				const settings = toSettings(name, {
					...entry,
					...(entry.url === undefined ? {} : { url: resolve(entry.url) }),
					...(entry.headers === undefined ? {} : { headers: mapValues(entry.headers, resolve) }),
					...(entry.env === undefined ? {} : { env: mapValues(entry.env, resolve) }),
					...(entry.args === undefined ? {} : { args: entry.args.map(resolve) }),
				});
				servers[name] = settings;
			} catch (error) {
				problems[name] = (error as Error).message;
			}
		}
		return { servers, problems, disabled };
	}

	/**
	 * Add a server, or replace the one of that name. Header and environment values become secrets; a value that is
	 * already a `${NAME}` reference stays one, and `SECRET_SHOWN` keeps the secret the server had. Returns the entry as
	 * kept.
	 */
	async put(name: string, input: unknown): Promise<McpServerEntry> {
		const entry = parseEntry(name, input);
		const { entries, disabled } = await this.document();
		const before = entries[name];
		const needsKey = [entry.headers, entry.env].some(
			(values) => values !== undefined && Object.values(values).some((value) => !isReference(value)),
		);
		const keeps = needsKey || existsSync(this.secretsFile);
		const secrets = keeps ? await this.secrets() : {};
		const store = (kind: "headers" | "env", values: Readonly<Record<string, string>> | undefined) => {
			if (values === undefined) return undefined;
			const out: Record<string, string> = {};
			for (const [key, value] of Object.entries(values)) {
				if (value === SECRET_SHOWN) {
					const old = before?.[kind]?.[key];
					if (old === undefined) throw new McpEntryError(`mcp.${name}.${kind}.${key}: no value kept yet; give it`);
					out[key] = old;
				} else if (isReference(value)) out[key] = value;
				else {
					const variable = secretName(name, key);
					secrets[variable] = value;
					out[key] = `\${${variable}}`;
				}
			}
			return out;
		};
		const headers = store("headers", entry.headers);
		const env = store("env", entry.env);
		const kept_: McpServerEntry = {
			...entry,
			...(headers === undefined ? {} : { headers }),
			...(env === undefined ? {} : { env }),
		};
		// Secrets the server had that it no longer names go.
		const named = new Set(ownSecrets(kept_));
		for (const variable of ownSecrets(before)) if (!named.has(variable)) delete secrets[variable];
		entries[name] = kept_;
		await this.save(entries, keeps ? secrets : undefined, disabled);
		return kept_;
	}

	/** Remove a server and its secrets. False when there was none of that name. */
	async remove(name: string): Promise<boolean> {
		const { entries, disabled } = await this.document();
		const entry = entries[name];
		if (entry === undefined) return false;
		delete entries[name];
		let secrets: Record<string, string> | undefined;
		if (existsSync(this.secretsFile)) {
			secrets = await this.secrets();
			for (const variable of ownSecrets(entry)) delete secrets[variable];
		}
		await this.save(
			entries,
			secrets,
			disabled.filter((other) => other !== name),
		);
		return true;
	}

	private async save(
		entries: Record<string, McpServerEntry>,
		secrets: Record<string, string> | undefined,
		disabled: readonly string[],
	) {
		const sealed = secrets === undefined ? undefined : seal(this.key(), JSON.stringify(secrets));
		const write = async () => {
			await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
			if (sealed !== undefined) await atomic(this.secretsFile, sealed);
			const document = disabled.length === 0 ? { mcpServers: entries } : { mcpServers: entries, disabled };
			await atomic(this.file, `${JSON.stringify(document, null, 2)}\n`);
		};
		this.writing = this.writing.then(write, write);
		await this.writing;
	}
}

/** A server entry the list or the API refuses. */
export class McpEntryError extends Error {}

/** Where an agent's own list is kept: `<storage>/mcp-servers/<agent>.json`. */
export function managedMcpFile(storage: string, agent: string): string {
	return join(storage, "mcp-servers", `${agent}.json`);
}

async function atomic(file: string, body: string | Buffer): Promise<void> {
	const temporary = `${file}.${process.pid}.tmp`;
	await writeFile(temporary, body, { mode: 0o600 });
	await rename(temporary, file);
}

function mapValues(values: Readonly<Record<string, string>>, f: (value: string) => string): Record<string, string> {
	return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, f(value)]));
}

function masked(values: Readonly<Record<string, string>>): Record<string, string> {
	return mapValues(values, (value) => (isOwnSecret(value) ? SECRET_SHOWN : value));
}

const isReference = (value: string) => /^\$\{[A-Za-z_][A-Za-z0-9_]*(:-[^}]*)?\}$/.test(value);
const isOwnSecret = (value: string) => /^\$\{MCP_[A-Z0-9_]+\}$/.test(value);
/** The kept secrets an entry names. */
function ownSecrets(entry: McpServerEntry | undefined): string[] {
	return [...Object.values(entry?.headers ?? {}), ...Object.values(entry?.env ?? {})].flatMap((value) => {
		const match = /^\$\{(MCP_[A-Z0-9_]+)\}$/.exec(value);
		return match === null ? [] : [match[1] as string];
	});
}

const secretPrefix = (server: string) => `MCP_${server.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_`;

/** The secret a server's header or environment value is kept under: `MCP_<SERVER>_<NAME>`. */
export function secretName(server: string, key: string): string {
	return `${secretPrefix(server)}${key.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/** `${NAME}` and `${NAME:-default}` in `text` replaced by their values, as Claude Code expands `.mcp.json`. */
export function expand(text: string, value: (name: string) => string | undefined): string {
	return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_all, name: string, fallback?: string) => {
		const found = value(name);
		if (found !== undefined && found !== "") return found;
		if (fallback !== undefined) return fallback;
		throw new McpEntryError(`\${${name}} has no value: it is not a kept secret, nor set in the environment`);
	});
}

/** An entry from the API or a pasted configuration, checked. */
export function parseEntry(name: string, input: unknown): McpServerEntry {
	if (!/^[A-Za-z0-9_-]+$/.test(name) || name.length > 40) {
		throw new McpEntryError(
			`a server's name may use only letters, digits, - and _ (at most 40), not ${JSON.stringify(name)}`,
		);
	}
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		throw new McpEntryError(`mcp.${name}: give an object, such as { "url": "https://..." }`);
	}
	const entry = input as Record<string, unknown>;
	for (const key of Object.keys(entry)) {
		if (!FIELDS.has(key)) throw new McpEntryError(`mcp.${name}: unknown field ${key}`);
	}
	const strings = (key: string) => {
		const value = entry[key];
		if (value === undefined) return;
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new McpEntryError(`mcp.${name}.${key}: give an object of text values`);
		}
		for (const [k, v] of Object.entries(value)) {
			if (typeof v !== "string") throw new McpEntryError(`mcp.${name}.${key}.${k} must be text`);
		}
	};
	strings("headers");
	strings("env");
	for (const key of ["url", "command", "cwd", "type"]) {
		if (entry[key] !== undefined && typeof entry[key] !== "string")
			throw new McpEntryError(`mcp.${name}.${key} must be text`);
	}
	for (const key of ["args", "tools"]) {
		const value = entry[key];
		if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== "string"))) {
			throw new McpEntryError(`mcp.${name}.${key} must be a list of text`);
		}
	}
	if (entry.timeoutMs !== undefined && (typeof entry.timeoutMs !== "number" || entry.timeoutMs <= 0)) {
		throw new McpEntryError(`mcp.${name}.timeoutMs must be a positive number`);
	}
	if (entry.oauth !== undefined && entry.oauth !== true && (typeof entry.oauth !== "object" || entry.oauth === null)) {
		throw new McpEntryError(`mcp.${name}.oauth must be true or { clientId, clientSecret, scope }`);
	}
	const type = entry.type as string | undefined;
	if (type === "sse") {
		throw new McpEntryError(
			`mcp.${name}: the old SSE transport is not supported; use the server's Streamable HTTP URL`,
		);
	}
	if (type !== undefined && !["http", "streamable-http", "stdio"].includes(type)) {
		throw new McpEntryError(`mcp.${name}.type must be "http" or "stdio"`);
	}
	if (type === "stdio" && entry.command === undefined)
		throw new McpEntryError(`mcp.${name}: type stdio needs command`);
	if ((type === "http" || type === "streamable-http") && entry.url === undefined) {
		throw new McpEntryError(`mcp.${name}: type http needs url`);
	}
	const clean = Object.fromEntries(
		Object.entries(entry).filter(([key, value]) => key !== "type" && value !== undefined),
	);
	// What gbot itself would refuse, with references left as they are.
	toSettings(name, clean as McpServerEntry, false);
	return clean as McpServerEntry;
}

/** An entry as `McpServerSettings`, checked as the config's are. */
function toSettings(name: string, entry: McpServerEntry, resolved = true): McpServerSettings {
	const { type: _type, ...settings } = entry;
	try {
		validateServer(
			name,
			resolved || settings.url === undefined || !settings.url.includes("${")
				? settings
				: { ...settings, url: "https://placeholder.invalid/" },
		);
	} catch (error) {
		throw new McpEntryError((error as Error).message);
	}
	return settings;
}
