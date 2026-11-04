// Layered memory: what the agent keeps between conversations. A core profile and the last few days' logs are in every
// prompt, a scratchpad holds notes that expire, long-term notes are searched with SQLite full-text search, and
// Markdown skills are loaded by name. Everything lives in the agent's own storage. See "Memory" in
// docs/PROGRAMMERS_MANUAL.md.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	defineDoc,
	defineExtension,
	defineTool,
	type Extension,
	type JsonObject,
	section,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { AgentHost } from "./agent-host.ts";
import { type Approvals, refused } from "./approvals.ts";

/** Memory settings, `memory` in the config. */
export interface MemorySettings {
	/** A directory of Markdown skills (`<name>.md`, with `description:` in front matter) the agent can load. */
	readonly skills?: string;
	/** Days of logs in every prompt, today included. Default 3. */
	readonly logDays?: number;
	/** Days a scratchpad entry lasts unless the agent says otherwise. Default 7. */
	readonly scratchpadDays?: number;
	/** IANA time zone that dates the logs, such as `Europe/Rome`. Default: the server's. */
	readonly timezone?: string;
}

export interface MemoryOptions extends MemorySettings {
	/** Where skills the agent writes are saved: `<dir>/<name>.md`. Default: none, so the agent cannot write skills. */
	readonly ownSkills?: string;
	/** Asks the owner before the agent saves a skill; without it, saving skills is refused. */
	readonly approvals?: Approvals;
	/** The clock that dates the prompt ("Today is ..."): the harness's, such as an eval world's. Default `Date.now`. */
	readonly now?: () => number;
}

type LogEntry = { at: string; text: string };
type Scratch = { text: string; expiresAt: string };
type Core = {
	profile: string;
	/** By local date (`YYYY-MM-DD`), then by the tool call that wrote the entry. */
	logs: { [date: string]: { [taskId: string]: LogEntry } };
	scratch: { [key: string]: Scratch };
};
export type Note = { title: string; text: string; createdAt: string; updatedAt: string };
type Notes = { notes: { [id: string]: Note } };

const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
	info.deltasSinceBase >= 50;
const CoreDoc = defineDoc<Core>({
	kind: "gbot.memory",
	version: 1,
	scope: "session",
	initial: () => ({ profile: "", logs: {}, scratch: {} }),
	checkpointWhen,
});
const NotesDoc = defineDoc<Notes>({
	kind: "gbot.notes",
	version: 1,
	scope: "session",
	initial: () => ({ notes: {} }),
	checkpointWhen,
});

/** What the agent knows about one user, in that user's own conversation. */
const UserProfileDoc = defineDoc<{ profile: string }>({
	kind: "gbot.memory.user",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ profile: "" }),
	checkpointWhen: () => false,
});

/** Who a conversation belongs to, for an agent with several users; see `Memory.useUsers()`. */
export interface MemoryUsers {
	/** The user of a conversation other than the first owner's, or `undefined`. */
	otherUser(conversationId: unknown): string | undefined;
}

const PROFILE_MAX = 4000;
const LOG_ENTRY_MAX = 1000;
const LOG_DAY_SHOWN = 4000;
const LOG_DAYS_KEPT = 365;
const NOTE_MAX = 20_000;
const SKILL_NAME = /^[a-z][a-z0-9-]{0,62}$/;
const DAY_MS = 86_400_000;

/** A skill: Markdown instructions the agent loads by name when its description fits the task. */
export interface Skill {
	readonly name: string;
	readonly description: string;
	readonly body: string;
	/** `config`: from the skills directory; `agent`: written by the agent with the owner's approval. */
	readonly source: "config" | "agent";
}

/** A search hit: a note, or a day's log. */
export interface MemoryHit {
	readonly kind: "note" | "log";
	/** The note's ID, or the log's date. */
	readonly id: string;
	readonly title: string;
	readonly snippet: string;
}

/**
 * An agent's memory. Make one, pass `memory.extension` to the agent, and `attach()` the open host. The extension's
 * sections put the profile, the recent logs, the scratchpad and the list of skills in every prompt; its tools let the
 * agent change them and search its notes.
 */
export class Memory {
	readonly extension: Extension;
	private readonly options: MemoryOptions;
	private host?: AgentHost;
	private readonly ready: Promise<void>;
	private resolveReady!: () => void;
	private index?: DatabaseSync;
	private skills = new Map<string, Skill>();
	private users?: MemoryUsers;

	constructor(options: MemoryOptions = {}) {
		this.options = options;
		if (options.timezone !== undefined) dateIn(Date.now(), options.timezone); // throws on an unknown zone
		this.ready = new Promise((resolve) => {
			this.resolveReady = resolve;
		});
		const logDays = options.logDays ?? 3;
		const scratchDays = options.scratchpadDays ?? 7;
		const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
		const failed = (value: string) => ({ output: [{ type: "text" as const, text: value }], isError: true });
		this.extension = defineExtension({
			name: "gbot.memory",
			sections: [
				section("memory", async (input, context) => {
					const core = (await input.read.snapshot(CoreDoc, context)) ?? { profile: "", logs: {}, scratch: {} };
					const user = this.users?.otherUser(input.conversationId);
					const now = (this.options.now ?? Date.now)();
					if (user === undefined) return renderMemory(core, logDays, this.options.timezone, now);
					const own = (await input.read.snapshot(UserProfileDoc, input.conversationId, context))?.profile ?? "";
					return renderMemory(core, logDays, this.options.timezone, now, { name: user, profile: own });
				}),
				section("skills", () => {
					if (this.skills.size === 0) return undefined;
					const lines = [...this.skills.values()].map((skill) => `- ${skill.name}: ${skill.description}`);
					return `Skills you can load with skill_load when one fits the task:\n${lines.join("\n")}`;
				}),
			],
			tools: [
				defineTool({
					name: "memory_profile",
					description:
						"Replace your core profile: what you always need to know about the owner and your role (names, " +
						`preferences, standing instructions). It is in every prompt; keep it under ${PROFILE_MAX} characters. ` +
						"Pass the whole new profile, not a change.",
					parameters: Type.Object({ text: Type.String() }),
					replay: "safe",
					execute: async ({ text: profile }, api, context) => {
						if (profile.length > PROFILE_MAX)
							return failed(`The profile is longer than ${PROFILE_MAX} characters.`);
						const user = this.users?.otherUser(api.conversationId);
						await api.commit(async (tx) => {
							if (user === undefined) (await tx.doc(CoreDoc)).profile = profile.trim();
							else (await tx.doc(UserProfileDoc, api.conversationId)).profile = profile.trim();
						}, context);
						return text(user === undefined ? "Profile saved." : `Profile of ${user} saved.`);
					},
				}),
				defineTool({
					name: "memory_log",
					description:
						"Add a line to today's log: what you did or learned that you may need in the next few days. " +
						`The last ${logDays} days of logs are in every prompt; older days are found with memory_search.`,
					parameters: Type.Object({ text: Type.String() }),
					replay: "safe",
					execute: async ({ text: line }, api, context) => {
						if (line.trim() === "") return failed("The log line is empty.");
						const now = api.now();
						const date = dateIn(now, this.options.timezone);
						const entry = { at: new Date(now).toISOString(), text: line.trim().slice(0, LOG_ENTRY_MAX) };
						await api.commit(async (tx) => {
							const core = await tx.doc(CoreDoc);
							core.logs[date] ??= {};
							(core.logs[date] as { [taskId: string]: LogEntry })[String(api.taskId)] = entry;
							for (const old of Object.keys(core.logs).sort().slice(0, -LOG_DAYS_KEPT)) delete core.logs[old];
						}, context);
						this.indexLog(date, entry.text);
						return text(`Logged for ${date}.`);
					},
				}),
				defineTool({
					name: "scratchpad_set",
					description:
						"Keep a short working note under a key, such as the state of a task in progress; it is in every prompt " +
						`until it expires (default ${scratchDays} days). An empty text removes the key.`,
					parameters: Type.Object({
						key: Type.String(),
						text: Type.String(),
						days: Type.Optional(Type.Number({ description: "Days until it expires, 1 to 90." })),
					}),
					replay: "safe",
					execute: async ({ key, text: value, days }, api, context) => {
						const name = key.trim();
						if (name === "") return failed("The key is empty.");
						const keep = Math.min(Math.max(days ?? scratchDays, 1), 90);
						const expiresAt = new Date(api.now() + keep * DAY_MS).toISOString();
						await api.commit(async (tx) => {
							const core = await tx.doc(CoreDoc);
							if (value.trim() === "") delete core.scratch[name];
							else core.scratch[name] = { text: value.trim().slice(0, LOG_ENTRY_MAX), expiresAt };
							for (const [other, entry] of Object.entries(core.scratch)) {
								if (Date.parse(entry.expiresAt) <= api.now()) delete core.scratch[other];
							}
						}, context);
						return text(
							value.trim() === "" ? `Removed ${name}.` : `Kept ${name} until ${expiresAt.slice(0, 10)}.`,
						);
					},
				}),
				defineTool({
					name: "note_save",
					description:
						"Save a long-term note, found later with memory_search: facts, documents, decisions worth keeping. " +
						"Give `id` to replace a note you saved before.",
					parameters: Type.Object({
						title: Type.String(),
						text: Type.String(),
						id: Type.Optional(Type.String()),
					}),
					replay: "safe",
					execute: async ({ title, text: body, id }, api, context) => {
						if (body.length > NOTE_MAX) return failed(`The note is longer than ${NOTE_MAX} characters.`);
						const noteId =
							id?.trim() || `n${createHash("sha256").update(String(api.taskId)).digest("hex").slice(0, 8)}`;
						const now = new Date(api.now()).toISOString();
						const note = await api.commit(async (tx) => {
							const notes = await tx.doc(NotesDoc);
							const existing = notes.notes[noteId];
							if (id !== undefined && existing === undefined) return undefined;
							const next: Note = {
								title: title.trim(),
								text: body,
								createdAt: existing?.createdAt ?? now,
								updatedAt: now,
							};
							notes.notes[noteId] = next;
							return next;
						}, context);
						if (note === undefined) return failed(`There is no note ${noteId}.`);
						await this.ready;
						this.indexNote(noteId, note);
						return text(`Saved note ${noteId}.`);
					},
				}),
				defineTool({
					name: "note_delete",
					description: "Delete a long-term note by its ID.",
					parameters: Type.Object({ id: Type.String() }),
					replay: "safe",
					execute: async ({ id }, api, context) => {
						const gone = await api.commit(async (tx) => {
							const notes = await tx.doc(NotesDoc);
							const found = notes.notes[id] !== undefined;
							delete notes.notes[id];
							return found;
						}, context);
						await this.ready;
						this.index?.prepare("DELETE FROM memory WHERE kind = 'note' AND id = ?").run(id);
						return gone ? text(`Deleted note ${id}.`) : failed(`There is no note ${id}.`);
					},
				}),
				defineTool({
					name: "memory_search",
					description:
						"Search your long-term notes and past days' logs by words (full-text search: all the words must " +
						'appear; use OR for either, "quotes" for a phrase). Read a whole note with note_read.',
					parameters: Type.Object({
						query: Type.String(),
						limit: Type.Optional(Type.Number({ description: "At most this many hits, default 10." })),
					}),
					replay: "safe",
					execute: async ({ query, limit }) => {
						const hits = await this.search(query, limit ?? 10);
						if (hits.length === 0) return text("Nothing found.");
						return text(hits.map((hit) => `${hit.kind} ${hit.id}: ${hit.title}\n  ${hit.snippet}`).join("\n"));
					},
				}),
				defineTool({
					name: "note_read",
					description: "Read a long-term note, or a day's whole log (`id` a date, YYYY-MM-DD).",
					parameters: Type.Object({ id: Type.String() }),
					replay: "safe",
					execute: async ({ id }, api, context) => {
						if (/^\d{4}-\d{2}-\d{2}$/.test(id)) {
							const core = (await api.snapshot(CoreDoc, context)) ?? { profile: "", logs: {}, scratch: {} };
							const day = core.logs[id];
							return day === undefined ? failed(`No log for ${id}.`) : text(logText(day, this.options.timezone));
						}
						const notes = (await api.snapshot(NotesDoc, context)) ?? { notes: {} };
						const note = notes.notes[id];
						return note === undefined
							? failed(`There is no note ${id}.`)
							: text(`# ${note.title}\n\n${note.text}`);
					},
				}),
				defineTool({
					name: "skill_load",
					description: "Load a skill's full instructions by its name, from the list of skills.",
					parameters: Type.Object({ name: Type.String() }),
					replay: "safe",
					execute: async ({ name }) => {
						await this.ready;
						const skill = this.skills.get(name.trim());
						return skill === undefined ? failed(`There is no skill ${name}.`) : text(skill.body);
					},
				}),
				defineTool({
					name: "skill_save",
					description:
						"Save a new skill, or replace one you saved: Markdown instructions for a kind of task you will meet " +
						"again. The owner approves each save.",
					parameters: Type.Object({
						name: Type.String({ description: "Lowercase letters, digits and dashes." }),
						description: Type.String({ description: "One line: when to use it." }),
						body: Type.String({ description: "The instructions, in Markdown." }),
						approval_reason: Type.Optional(Type.String()),
					}),
					replay: "safe",
					execute: async (args, api, context) => {
						const dir = this.options.ownSkills;
						const approvals = this.options.approvals;
						if (dir === undefined || approvals === undefined)
							return failed("This server does not let you save skills.");
						if (!SKILL_NAME.test(args.name))
							return failed("A skill name is lowercase letters, digits and dashes.");
						if (this.skills.get(args.name)?.source === "config") {
							return failed(`${args.name} is a skill from the config; pick another name.`);
						}
						const request = await approvals.ask(
							api,
							{
								tool: "skill_save",
								args: { name: args.name, description: args.description, body: args.body } as JsonObject,
								reason: args.approval_reason ?? "",
							},
							context,
						);
						if (request.status !== "approved") return refused(request);
						await mkdir(dir, { recursive: true });
						const description = args.description.replace(/\s+/g, " ").trim();
						await writeFile(
							join(dir, `${args.name}.md`),
							`---\ndescription: ${description}\n---\n\n${args.body.trim()}\n`,
						);
						this.skills.set(args.name, { name: args.name, description, body: args.body.trim(), source: "agent" });
						return text(`Saved skill ${args.name}.`);
					},
				}),
			],
		});
	}

	/** Bind to the open host: load the skills and build the search index from the stored notes and logs. */
	async attach(host: AgentHost, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		this.host = host;
		const { DatabaseSync } = await import("node:sqlite");
		const index = new DatabaseSync(":memory:");
		index.exec("CREATE VIRTUAL TABLE memory USING fts5(kind UNINDEXED, id UNINDEXED, title, body)");
		this.index = index;
		const notes = await host.harness.snapshot(NotesDoc, context);
		for (const [id, note] of Object.entries(notes?.notes ?? {})) this.indexNote(id, note);
		const core = await host.harness.snapshot(CoreDoc, context);
		for (const [date, day] of Object.entries(core?.logs ?? {}))
			this.indexLog(date, logText(day, this.options.timezone), true);
		this.skills = new Map();
		if (this.options.skills !== undefined) await this.loadSkills(this.options.skills, "config");
		if (this.options.ownSkills !== undefined) await this.loadSkills(this.options.ownSkills, "agent");
		this.resolveReady();
	}

	/**
	 * Give each user other than the first owner a profile of their own: in their conversation the prompt shows the
	 * owner's core profile and theirs, and `memory_profile` writes theirs. Call before the host opens.
	 */
	useUsers(users: MemoryUsers): void {
		this.users = users;
	}

	/** A user's own profile, read from their conversation. */
	async userProfile(conversationId: unknown, context: Context = BACKGROUND_CONTEXT): Promise<string> {
		const host = this.requireHost();
		return (await host.harness.snapshot(UserProfileDoc, conversationId as never, context))?.profile ?? "";
	}

	/** The profile, logs and scratchpad, as stored. */
	async core(context: Context = BACKGROUND_CONTEXT): Promise<Core> {
		const core = await this.requireHost().harness.snapshot(CoreDoc, context);
		return JSON.parse(JSON.stringify(core ?? { profile: "", logs: {}, scratch: {} })) as Core;
	}

	/** Replace the profile, as the owner. */
	async setProfile(text: string, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		if (text.length > PROFILE_MAX) throw new Error(`the profile is longer than ${PROFILE_MAX} characters`);
		await this.requireHost().root.commit(async (tx) => {
			(await tx.doc(CoreDoc)).profile = text.trim();
		}, context);
	}

	/** Every long-term note, by ID. */
	async notes(context: Context = BACKGROUND_CONTEXT): Promise<{ [id: string]: Note }> {
		const notes = await this.requireHost().harness.snapshot(NotesDoc, context);
		return { ...(notes?.notes ?? {}) };
	}

	/** Search notes and logs, best first. */
	async search(query: string, limit = 10): Promise<MemoryHit[]> {
		await this.ready;
		const index = this.index;
		if (index === undefined || query.trim() === "") return [];
		const run = (match: string) =>
			index
				.prepare(
					"SELECT kind, id, title, snippet(memory, 3, '[', ']', '…', 12) AS snippet FROM memory WHERE memory MATCH ? ORDER BY bm25(memory) LIMIT ?",
				)
				.all(match, Math.min(Math.max(Math.trunc(limit), 1), 50)) as unknown as MemoryHit[];
		try {
			return run(query);
		} catch {
			// Not valid FTS5 syntax: search the words as plain terms.
			const words = query.match(/[\p{L}\p{N}]+/gu) ?? [];
			return words.length === 0 ? [] : run(words.map((word) => `"${word}"`).join(" "));
		}
	}

	/** The loaded skills. */
	listSkills(): Skill[] {
		return [...this.skills.values()];
	}

	private requireHost(): AgentHost {
		if (this.host === undefined) throw new Error("memory: attach() the host first");
		return this.host;
	}

	private indexNote(id: string, note: Note): void {
		const index = this.index;
		if (index === undefined) return;
		index.prepare("DELETE FROM memory WHERE kind = 'note' AND id = ?").run(id);
		index
			.prepare("INSERT INTO memory (kind, id, title, body) VALUES ('note', ?, ?, ?)")
			.run(id, note.title, note.text);
	}

	/** Add a line to a day's indexed log, or with `whole` index a whole day. */
	private indexLog(date: string, text: string, whole = false): void {
		const index = this.index;
		if (index === undefined) return;
		const row = index.prepare("SELECT body FROM memory WHERE kind = 'log' AND id = ?").get(date) as
			| { body: string }
			| undefined;
		index.prepare("DELETE FROM memory WHERE kind = 'log' AND id = ?").run(date);
		const body = whole || row === undefined ? text : `${row.body}\n${text}`;
		index
			.prepare("INSERT INTO memory (kind, id, title, body) VALUES ('log', ?, ?, ?)")
			.run(date, `Log of ${date}`, body);
	}

	private async loadSkills(dir: string, source: Skill["source"]): Promise<void> {
		let files: string[];
		try {
			files = await readdir(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" && source === "agent") return;
			throw new Error(`memory.skills: cannot read ${dir}: ${(error as Error).message}`);
		}
		for (const file of files.sort()) {
			const name = file.replace(/\.md$/, "");
			if (!file.endsWith(".md") || !SKILL_NAME.test(name)) continue;
			if (source === "agent" && this.skills.get(name)?.source === "config") continue;
			const skill = parseSkill(name, await readFile(join(dir, file), "utf8"), source);
			this.skills.set(name, skill);
		}
	}
}

/** A skill file: optional front matter with `description:`, then the Markdown body. */
export function parseSkill(name: string, text: string, source: Skill["source"] = "config"): Skill {
	const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
	const body = (front === null ? text : text.slice(front[0].length)).trim();
	const description =
		/^description:\s*(.+)$/m.exec(front?.[1] ?? "")?.[1]?.trim() ??
		body
			.split("\n")
			.find((line) => line.trim() !== "")
			?.replace(/^#+\s*/, "")
			.trim() ??
		name;
	return { name, description, body, source };
}

/** The memory section of the prompt. */
export function renderMemory(
	core: Core,
	logDays: number,
	timezone: string | undefined,
	now: number,
	/** In the conversation of a user other than the owner: who they are and what the agent knows about them. */
	user?: { readonly name: string; readonly profile: string },
): string | undefined {
	const parts: string[] = [];
	if (user === undefined) {
		parts.push(
			core.profile === ""
				? "Core profile: (empty). Save what you learn about the owner and your role with memory_profile."
				: `Core profile:\n${core.profile}`,
		);
	} else {
		parts.push(
			`You are talking with ${user.name}, not the owner. The owner's core profile, which you cannot change here:\n` +
				(core.profile === "" ? "(empty)" : core.profile),
			user.profile === ""
				? `Profile of ${user.name}: (empty). Save what you learn about them with memory_profile.`
				: `Profile of ${user.name}:\n${user.profile}`,
		);
	}
	const days = Object.keys(core.logs)
		.sort()
		.filter((date) => date > dateIn(now - logDays * DAY_MS, timezone))
		.slice(-logDays);
	if (days.length > 0) {
		const logs = days.map((date) => {
			const text = logText(core.logs[date] ?? {}, timezone);
			return `${date}:\n${text.length > LOG_DAY_SHOWN ? `…${text.slice(-LOG_DAY_SHOWN)}` : text}`;
		});
		parts.push(`Recent logs (memory_search finds older ones):\n${logs.join("\n")}`);
	}
	const scratch = Object.entries(core.scratch)
		.filter(([, entry]) => Date.parse(entry.expiresAt) > now)
		.sort(([a], [b]) => a.localeCompare(b));
	if (scratch.length > 0) {
		parts.push(
			`Scratchpad:\n${scratch.map(([key, entry]) => `- ${key} (until ${entry.expiresAt.slice(0, 10)}): ${entry.text}`).join("\n")}`,
		);
	}
	parts.push(`Today is ${dateIn(now, timezone)}.`);
	return parts.join("\n\n");
}

function logText(day: { [taskId: string]: LogEntry }, timezone: string | undefined): string {
	const time = new Intl.DateTimeFormat("en-GB", {
		timeZone: timezone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	return Object.values(day)
		.sort((a, b) => a.at.localeCompare(b.at))
		.map((entry) => `- ${time.format(Date.parse(entry.at))} ${entry.text}`)
		.join("\n");
}

/** `YYYY-MM-DD` of a time in a time zone. */
export function dateIn(time: number, timezone?: string): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(time);
}
