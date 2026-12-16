// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Layered memory: what the agent keeps between conversations. A core profile and the last few days' logs are in every
// prompt, a scratchpad holds notes that expire, long-term notes are searched with SQLite full-text search, and
// Markdown skills are loaded by name: one file each, or a folder with a SKILL.md and the files it needs, as Claude
// Code has them. Everything else lives in the agent's own storage. See "Memory" in docs/PROGRAMMERS_MANUAL.md.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
	type Tx,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { AgentHost } from "./agent-host.ts";
import { type Approvals, refused } from "./approvals.ts";

/** Memory settings, `memory` in the config. */
export interface MemorySettings {
	/**
	 * A directory of skills the agent can load, or several. A skill is a Markdown file (`<name>.md`, with
	 * `description:` in front matter) or a folder (`<name>/SKILL.md`, with `name:` and `description:` in front matter,
	 * and any files the skill needs beside it).
	 */
	readonly skills?: string | readonly string[];
	/** Days of logs in every prompt, today included. Default 3. */
	readonly logDays?: number;
	/** Days a scratchpad entry lasts unless the agent says otherwise. Default 7. */
	readonly scratchpadDays?: number;
	/** IANA time zone that dates the logs, such as `Europe/Rome`. Default: the server's. */
	readonly timezone?: string;
	/**
	 * Archive a skill the agent wrote once it has gone this many days without being loaded, unless the owner pinned it:
	 * it leaves the prompt's list and its history keeps it, to restore like a deleted skill. Default: never.
	 */
	readonly archiveSkillsAfterDays?: number;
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

/** Each skill's use, by name: when it was last loaded or written, how often it was loaded, and the owner's pin. */
type SkillUse = { lastUsed: string; uses: number; pinned?: boolean; archivedAt?: string };
const SkillsDoc = defineDoc<{ skills: { [name: string]: SkillUse } }>({
	kind: "gbot.skills",
	version: 1,
	scope: "session",
	initial: () => ({ skills: {} }),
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
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SKILL_DESCRIPTION_MAX = 1024;
/** Earlier versions kept of each skill the agent writes. */
const SKILL_VERSIONS_KEPT = 20;
/** The most files a skill folder may hold beside its SKILL.md. */
const SKILL_FILES_MAX = 200;
/** The most characters of a skill's file that `skill_load` returns. */
const SKILL_FILE_SHOWN = 100_000;
/** The most bytes `skill_copy` puts on the agent's computer for one skill. */
const SKILL_COPY_MAX = 20 * 1024 * 1024;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** A skill: Markdown instructions the agent loads by name when its description fits the task. */
export interface Skill {
	readonly name: string;
	readonly description: string;
	readonly body: string;
	/** `config`: from the skills directory; `agent`: written by the agent with the owner's approval. */
	readonly source: "config" | "agent";
	/** A folder skill's own directory on this machine; `undefined` for a skill that is one file. */
	readonly dir?: string;
	/** A folder skill's other files (scripts, references, templates), as paths below `dir` with `/` between parts. */
	readonly files: readonly string[];
	/** The name of the folder's skill file where it is not spelled `SKILL.md`, such as `skill.md`. */
	readonly entry?: string;
}

/** An earlier version of a skill the agent wrote, as `skillHistory()` gives it. */
export interface SkillVersion {
	readonly id: string;
	/** When this version was replaced or deleted, as an ISO time. */
	readonly at: string;
	readonly description: string;
	readonly body: string;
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
	private sweep?: ReturnType<typeof setInterval>;
	private readonly ready: Promise<void>;
	private resolveReady!: () => void;
	private index?: DatabaseSync;
	private skills = new Map<string, Skill>();
	private users?: MemoryUsers;

	constructor(options: MemoryOptions = {}) {
		this.options = options;
		if (options.timezone !== undefined) dateIn(Date.now(), options.timezone); // throws on an unknown zone
		const archive = options.archiveSkillsAfterDays;
		if (archive !== undefined && !(Number.isFinite(archive) && archive > 0)) {
			throw new TypeError("memory.archiveSkillsAfterDays must be a positive number of days");
		}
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
					description:
						"Load a skill's full instructions by its name, from the list of skills. With `file`, read one of the " +
						"files that come with the skill instead.",
					parameters: Type.Object({
						name: Type.String(),
						file: Type.Optional(
							Type.String({ description: "A path from the skill's list of files, such as reference/rates.md." }),
						),
					}),
					replay: "safe",
					execute: async ({ name, file }, api, context) => {
						await this.ready;
						const skill = this.skills.get(name.trim());
						if (skill === undefined) return failed(`There is no skill ${name}.`);
						if (file === undefined || file.trim() === "") {
							await api.commit((tx) => markUsed(tx, skill.name, api.now(), true), context);
							return text(renderSkill(skill));
						}
						const path = file.trim().replace(/^\.\//, "");
						if (skill.dir === undefined || !skill.files.includes(path)) {
							return failed(
								skill.files.length === 0
									? `Skill ${skill.name} has no files.`
									: `Skill ${skill.name} has no file ${file}. Its files:\n${skill.files.map((item) => `- ${item}`).join("\n")}`,
							);
						}
						let bytes: Buffer;
						try {
							bytes = await readFile(join(skill.dir, path));
						} catch (error) {
							return failed(`Cannot read ${path}: ${(error as Error).message}`);
						}
						if (bytes.includes(0)) {
							return failed(
								`${path} is not text. Copy the skill's files to your computer with skill_copy to use it.`,
							);
						}
						const content = bytes.toString("utf8");
						return text(
							content.length <= SKILL_FILE_SHOWN
								? content
								: `${content.slice(0, SKILL_FILE_SHOWN)}\n\n[Cut: the first ${SKILL_FILE_SHOWN} of ${content.length} ` +
										"characters. Copy the skill's files to your computer with skill_copy to read the rest.]",
						);
					},
				}),
				defineTool({
					name: "skill_copy",
					description:
						"Copy a skill's folder (its instructions and the files that come with it) to your computer, so you can " +
						"run its scripts and open its files with your own tools. Returns the directory.",
					parameters: Type.Object({ name: Type.String() }),
					replay: "safe",
					execute: async ({ name }, api, context) => {
						await this.ready;
						const skill = this.skills.get(name.trim());
						if (skill === undefined) return failed(`There is no skill ${name}.`);
						if (skill.dir === undefined || skill.files.length === 0) {
							return failed(`Skill ${skill.name} has no files to copy; skill_load has all of it.`);
						}
						const env = api.env;
						if (env === undefined) return failed("You have no computer to copy to.");
						const target = `${env.cwd.replace(/\/+$/, "")}/skills/${skill.name}`;
						try {
							const files: { path: string; bytes: Buffer; executable: boolean }[] = [];
							let size = 0;
							for (const path of [skill.entry ?? "SKILL.md", ...skill.files]) {
								const source = join(skill.dir, path);
								const bytes = await readFile(source);
								size += bytes.length;
								if (size > SKILL_COPY_MAX) {
									return failed(`Skill ${skill.name} is larger than ${SKILL_COPY_MAX / 1024 / 1024} MB.`);
								}
								files.push({ path, bytes, executable: ((await stat(source)).mode & 0o111) !== 0 });
							}
							const dirs = new Set(files.map((file) => dirOf(`${target}/${file.path}`)));
							for (const dir of [...dirs].sort()) {
								const made = await env.createDir(dir, { recursive: true }, context);
								if (!made.ok) throw made.error;
							}
							for (const file of files) {
								const written = await env.writeFile(`${target}/${file.path}`, file.bytes, context);
								if (!written.ok) throw written.error;
							}
							const executable = files.filter((file) => file.executable).map((file) => `${target}/${file.path}`);
							if (executable.length > 0) {
								const marked = await env.exec(["chmod", "+x", ...executable], undefined, context);
								if (!marked.ok) throw marked.error;
							}
						} catch (error) {
							return failed(`Could not copy skill ${skill.name}: ${(error as Error).message}`);
						}
						return text(
							`Copied skill ${skill.name} to ${target} (skills/${skill.name} in your working directory): ` +
								`SKILL.md and ${skill.files.length} ${skill.files.length === 1 ? "file" : "files"}.`,
						);
					},
				}),
				defineTool({
					name: "skill_save",
					description:
						"Save a new skill, or replace one you saved: Markdown instructions for a kind of task you will meet " +
						"again. To change part of a skill you saved, use skill_edit instead. The owner approves each save.",
					parameters: Type.Object({
						name: Type.String({ description: "Lowercase letters, digits and dashes." }),
						description: Type.String({ description: "One line: when to use it." }),
						body: Type.String({ description: "The instructions, in Markdown." }),
						approval_reason: Type.Optional(Type.String()),
					}),
					replay: "safe",
					execute: async (args, api, context) => {
						const approvals = this.options.approvals;
						if (this.options.ownSkills === undefined || approvals === undefined)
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
						await this.writeOwnSkill(args.name, args.description, args.body, api.now());
						await api.commit((tx) => markUsed(tx, args.name, api.now(), false), context);
						return text(`Saved skill ${args.name}.`);
					},
				}),
				defineTool({
					name: "skill_edit",
					description:
						"Change part of a skill you saved, in place: replace old_text, which must appear in the skill " +
						"exactly once, with new_text. Use it to fix a step, add one, or add a mistake to avoid, after a task " +
						"showed the skill was wrong or incomplete. The owner approves each edit, and the old version is kept.",
					parameters: Type.Object({
						name: Type.String({ description: "The skill's name." }),
						old_text: Type.String({ description: "Text from the skill's instructions, copied exactly." }),
						new_text: Type.String({ description: "What replaces it; empty removes it." }),
						description: Type.Optional(
							Type.String({ description: "A new one-line description, if it changes." }),
						),
						approval_reason: Type.Optional(Type.String()),
					}),
					replay: "safe",
					execute: async (args, api, context) => {
						const approvals = this.options.approvals;
						if (this.options.ownSkills === undefined || approvals === undefined)
							return failed("This server does not let you edit skills.");
						const skill = this.skills.get(args.name.trim());
						if (skill === undefined) return failed(`There is no skill ${args.name}.`);
						if (skill.source !== "agent")
							return failed(`${skill.name} is a skill from the config; only the owner changes it.`);
						if (args.old_text === "")
							return failed("old_text is empty: copy the text to replace from the skill.");
						const count = skill.body.split(args.old_text).length - 1;
						// After a crash the edit may be in already: then this call has nothing left to do.
						if (count === 0 && args.new_text !== "" && skill.body.includes(args.new_text))
							return text(`Edited skill ${skill.name}.`);
						if (count !== 1) {
							return failed(
								count === 0
									? `old_text is not in skill ${skill.name}; load it with skill_load and copy the text exactly.`
									: `old_text appears ${count} times in skill ${skill.name}; add words around it so it appears once.`,
							);
						}
						const request = await approvals.ask(
							api,
							{
								tool: "skill_edit",
								args: {
									name: skill.name,
									old_text: args.old_text,
									new_text: args.new_text,
									...(args.description === undefined ? {} : { description: args.description }),
								} as JsonObject,
								reason: args.approval_reason ?? "",
							},
							context,
						);
						if (request.status !== "approved") return refused(request);
						const current = this.skills.get(skill.name) ?? skill;
						if (!current.body.includes(args.old_text))
							return failed(`Skill ${skill.name} changed meanwhile; load it again.`);
						const body = current.body.replace(args.old_text, () => args.new_text);
						await this.writeOwnSkill(skill.name, args.description ?? current.description, body, api.now());
						await api.commit((tx) => markUsed(tx, skill.name, api.now(), false), context);
						return text(`Edited skill ${skill.name}.`);
					},
				}),
				defineTool({
					name: "skill_delete",
					description:
						"Delete a skill you saved with skill_save, such as one that is wrong or that a better one replaced. " +
						"The owner approves each delete, and can restore it.",
					parameters: Type.Object({
						name: Type.String({ description: "The skill's name." }),
						approval_reason: Type.Optional(Type.String()),
					}),
					replay: "safe",
					execute: async (args, api, context) => {
						const approvals = this.options.approvals;
						if (this.options.ownSkills === undefined || approvals === undefined)
							return failed("This server does not let you delete skills.");
						const skill = this.skills.get(args.name.trim());
						if (skill === undefined) return failed(`There is no skill ${args.name}.`);
						if (skill.source !== "agent")
							return failed(`${skill.name} is a skill from the config; only the owner removes it.`);
						const pinned = await api.commit(
							async (tx) => (await tx.doc(SkillsDoc)).skills[skill.name]?.pinned === true,
							context,
						);
						if (pinned) return failed(`The owner pinned ${skill.name}; only the owner removes it.`);
						const request = await approvals.ask(
							api,
							{
								tool: "skill_delete",
								args: { name: skill.name } as JsonObject,
								reason: args.approval_reason ?? "",
							},
							context,
						);
						if (request.status !== "approved") return refused(request);
						await this.deleteSkill(skill.name);
						return text(`Deleted skill ${skill.name}.`);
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
		const seen = new Map<string, string>();
		for (const dir of [this.options.skills ?? []].flat()) await this.loadSkills(dir, "config", seen);
		if (this.options.ownSkills !== undefined) await this.loadSkills(this.options.ownSkills, "agent", new Map());
		// A skill seen for the first time starts its count of unused days now.
		const known = (await host.harness.snapshot(SkillsDoc, context))?.skills ?? {};
		const fresh = [...this.skills.keys()].filter((name) => known[name] === undefined);
		if (fresh.length > 0) {
			await host.root.commit(async (tx) => {
				for (const name of fresh) await markUsed(tx, name, this.now(), false);
			}, context);
		}
		this.resolveReady();
		if (this.options.archiveSkillsAfterDays !== undefined) {
			await this.archiveUnused(context);
			// Checked hourly; a skill is archived within the hour after its days run out.
			this.sweep = setInterval(() => void this.archiveUnused().catch(() => undefined), HOUR_MS);
			this.sweep.unref();
		}
	}

	/** Stop the hourly check for skills to archive. */
	close(): void {
		if (this.sweep !== undefined) clearInterval(this.sweep);
		this.sweep = undefined;
	}

	/**
	 * Archive the skills the agent wrote that have gone `archiveSkillsAfterDays` without being loaded or written, and
	 * are not pinned: each is deleted with its history kept, so `restoreSkill()` brings it back, and the day's log says
	 * so. Returns their names. Runs at start and hourly when `archiveSkillsAfterDays` is set.
	 */
	async archiveUnused(context: Context = BACKGROUND_CONTEXT): Promise<string[]> {
		const days = this.options.archiveSkillsAfterDays;
		const host = this.host;
		if (days === undefined || host === undefined) return [];
		const now = this.now();
		const uses = (await host.harness.snapshot(SkillsDoc, context))?.skills ?? {};
		const stale = [...this.skills.values()].filter((skill) => {
			const use = uses[skill.name];
			return (
				skill.source === "agent" &&
				use !== undefined &&
				use.pinned !== true &&
				now - Date.parse(use.lastUsed) >= days * DAY_MS
			);
		});
		for (const skill of stale) await this.deleteSkill(skill.name);
		if (stale.length === 0) return [];
		const date = dateIn(now, this.options.timezone);
		await host.root.commit(async (tx) => {
			const doc = await tx.doc(SkillsDoc);
			for (const skill of stale) {
				const use = doc.skills[skill.name];
				if (use !== undefined) use.archivedAt = new Date(now).toISOString();
			}
			const core = await tx.doc(CoreDoc);
			core.logs[date] ??= {};
			const day = core.logs[date] as { [taskId: string]: LogEntry };
			for (const skill of stale) {
				day[`archive:${skill.name}:${now}`] = {
					at: new Date(now).toISOString(),
					text: `Archived skill ${skill.name}: not used for ${days} days. The owner can restore it.`,
				};
			}
		}, context);
		return stale.map((skill) => skill.name);
	}

	/** Each skill's use, by name, including archived skills: `{ lastUsed, uses, pinned?, archivedAt? }`. */
	async skillUse(context: Context = BACKGROUND_CONTEXT): Promise<Readonly<Record<string, Readonly<SkillUse>>>> {
		return (await this.requireHost().harness.snapshot(SkillsDoc, context))?.skills ?? {};
	}

	/**
	 * Pin a skill, or unpin it. A pinned skill is never archived, and the agent cannot delete it. `false` for no such
	 * skill.
	 */
	async pinSkill(name: string, pinned: boolean, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
		if (!this.skills.has(name)) return false;
		await this.requireHost().root.commit(async (tx) => {
			const doc = await tx.doc(SkillsDoc);
			doc.skills[name] ??= { lastUsed: new Date(this.now()).toISOString(), uses: 0 };
			const use = doc.skills[name] as SkillUse;
			if (pinned) use.pinned = true;
			else delete use.pinned;
		}, context);
		return true;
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

	/** A loaded skill by name, with its instructions, or `undefined`. */
	getSkill(name: string): Skill | undefined {
		return this.skills.get(name);
	}

	/**
	 * Delete a skill the agent wrote: its file goes from the agent's skills directory and it leaves the prompt's list.
	 * `false` for no such skill; a skill from the config's directories cannot be deleted here.
	 */
	async deleteSkill(name: string): Promise<boolean> {
		const skill = this.skills.get(name);
		if (skill === undefined) return false;
		if (skill.source !== "agent" || this.options.ownSkills === undefined) {
			throw new Error(`${name} is a skill from the config's directories; remove it there`);
		}
		await this.archive(name, this.now());
		await rm(join(this.options.ownSkills, `${name}.md`), { force: true });
		this.skills.delete(name);
		return true;
	}

	/**
	 * Write a skill of the agent's own, `<ownSkills>/<name>.md`, keeping the version it replaces in the skill's history.
	 */
	private async writeOwnSkill(name: string, description: string, body: string, now: number): Promise<void> {
		const dir = this.options.ownSkills;
		if (dir === undefined) throw new Error("this server does not keep skills the agent writes");
		await this.archive(name, now);
		await mkdir(dir, { recursive: true });
		const line = description.replace(/\s+/g, " ").trim();
		await writeFile(join(dir, `${name}.md`), `---\ndescription: ${line}\n---\n\n${body.trim()}\n`);
		this.skills.set(name, { name, description: line, body: body.trim(), source: "agent", files: [] });
	}

	/** Copy the agent's skill file, if there is one, into its history, and keep the newest `SKILL_VERSIONS_KEPT`. */
	private async archive(name: string, now: number): Promise<void> {
		const dir = this.options.ownSkills;
		if (dir === undefined) return;
		const current = await readFile(join(dir, `${name}.md`), "utf8").catch(() => undefined);
		if (current === undefined) return;
		const history = join(dir, ".history", name);
		await mkdir(history, { recursive: true });
		const taken = new Set(await readdir(history));
		const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
		let id = stamp;
		for (let n = 2; taken.has(`${id}.md`); n++) id = `${stamp}-${n}`;
		// The newest version is a copy of the current file: nothing to keep when the skill is written again unchanged.
		const newest = [...taken]
			.filter((file) => file.endsWith(".md"))
			.sort()
			.at(-1);
		if (newest !== undefined && (await readFile(join(history, newest), "utf8")) === current) return;
		await writeFile(join(history, `${id}.md`), current);
		const versions = [...taken, `${id}.md`].filter((file) => file.endsWith(".md")).sort();
		for (const old of versions.slice(0, -SKILL_VERSIONS_KEPT)) await rm(join(history, old), { force: true });
	}

	/**
	 * The earlier versions of a skill the agent wrote, newest first, including one it has since deleted: `id` names the
	 * version for `skillVersion()` and `restoreSkill()`, `at` is when it was replaced.
	 */
	async skillHistory(name: string): Promise<SkillVersion[]> {
		const dir = this.options.ownSkills;
		if (dir === undefined || !SKILL_NAME.test(name)) return [];
		const files = await readdir(join(dir, ".history", name)).catch(() => [] as string[]);
		const versions: SkillVersion[] = [];
		for (const file of files
			.filter((entry) => entry.endsWith(".md"))
			.sort()
			.reverse()) {
			const id = file.slice(0, -3);
			const text = await readFile(join(dir, ".history", name, file), "utf8");
			const skill = parseSkill(name, text, "agent");
			versions.push({ id, at: versionTime(id), description: skill.description, body: skill.body });
		}
		return versions;
	}

	/** The names of skills the agent wrote and later deleted that still have a history to restore from. */
	async deletedSkills(): Promise<string[]> {
		const dir = this.options.ownSkills;
		if (dir === undefined) return [];
		const names = await readdir(join(dir, ".history")).catch(() => [] as string[]);
		return names.filter((name) => SKILL_NAME.test(name) && !this.skills.has(name)).sort();
	}

	/**
	 * Make an earlier version the current one; the version it replaces goes into the history in turn. `false` for no
	 * such version. A skill from the config's directories cannot be restored over.
	 */
	async restoreSkill(name: string, id: string): Promise<boolean> {
		if (this.skills.get(name)?.source === "config") {
			throw new Error(`${name} is a skill from the config's directories; change it there`);
		}
		const version = (await this.skillHistory(name)).find((candidate) => candidate.id === id);
		if (version === undefined) return false;
		await this.writeOwnSkill(name, version.description, version.body, this.now());
		if (this.host !== undefined)
			await this.host.root.commit((tx) => markUsed(tx, name, this.now(), false), BACKGROUND_CONTEXT);
		return true;
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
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

	/**
	 * Load a directory's skills: each `<name>.md` file, and each folder that holds a `SKILL.md`. `seen` has where each
	 * name of this source came from, so that two skills with one name fail at start, not silently.
	 */
	private async loadSkills(dir: string, source: Skill["source"], seen: Map<string, string>): Promise<void> {
		let entries: string[];
		try {
			entries = await readdir(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" && source === "agent") return;
			throw new Error(`memory.skills: cannot read ${dir}: ${(error as Error).message}`);
		}
		for (const entry of entries.sort()) {
			if (entry.startsWith(".")) continue;
			const path = join(dir, entry);
			let skill: Skill | undefined;
			// stat() follows a link, so a skills directory can link to folders kept elsewhere.
			const isFolder = await stat(path).then(
				(info) => info.isDirectory(),
				(error: Error) => {
					throw new Error(`memory.skills: cannot read ${path}: ${error.message}`);
				},
			);
			if (isFolder) {
				skill = await readSkillFolder(path, entry, source);
			} else if (entry.endsWith(".md") && SKILL_NAME.test(entry.slice(0, -3))) {
				skill = parseSkill(entry.slice(0, -3), await readFile(path, "utf8"), source);
			}
			if (skill === undefined) continue;
			if (source === "agent" && this.skills.get(skill.name)?.source === "config") continue;
			const other = seen.get(skill.name);
			if (other !== undefined) {
				throw new Error(`memory.skills: two skills are named ${skill.name}: ${other} and ${path}`);
			}
			seen.set(skill.name, path);
			this.skills.set(skill.name, skill);
		}
	}
}

/**
 * A skill folder, as Claude Code has them: `SKILL.md` with `name:` and `description:` in front matter, and beside it
 * the files its instructions point to. `undefined` for a folder with no `SKILL.md`. The name is the front matter's,
 * else the folder's.
 */
async function readSkillFolder(dir: string, folder: string, source: Skill["source"]): Promise<Skill | undefined> {
	const entry = (await readdir(dir)).find((name) => /^skill\.md$/i.test(name));
	if (entry === undefined) return undefined;
	const text = await readFile(join(dir, entry), "utf8");
	const name = frontMatter(text).fields.get("name") ?? folder;
	if (!SKILL_NAME.test(name)) {
		throw new Error(
			`memory.skills: ${join(dir, entry)}: the skill's name is ${JSON.stringify(name)}; ` +
				"a name is lowercase letters, digits and dashes, 64 characters at most",
		);
	}
	const files: string[] = [];
	const walk = async (below: string): Promise<void> => {
		const items = await readdir(join(dir, below), { withFileTypes: true });
		for (const item of items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			// Hidden files stay out, and links are not followed: the folder is all there is to the skill.
			if (item.name.startsWith(".")) continue;
			const path = below === "" ? item.name : `${below}/${item.name}`;
			if (item.isDirectory()) await walk(path);
			else if (item.isFile() && path !== entry) files.push(path);
			if (files.length > SKILL_FILES_MAX) {
				throw new Error(`memory.skills: ${dir} holds more than ${SKILL_FILES_MAX} files`);
			}
		}
	};
	await walk("");
	return { ...parseSkill(name, text, source), dir, files, ...(entry === "SKILL.md" ? {} : { entry }) };
}

/**
 * A skill file's front matter and body. The front matter is read as `key: value` lines, which is all a skill needs
 * of YAML: a value may be quoted, and may run over indented lines (plain, or after `>` or `|`).
 */
function frontMatter(text: string): { fields: Map<string, string>; body: string } {
	const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
	const fields = new Map<string, string>();
	const lines = (front?.[1] ?? "").split(/\r?\n/);
	for (let at = 0; at < lines.length; at++) {
		const match = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(lines[at] as string);
		if (match === null) continue;
		const first = (match[2] as string).trim();
		const parts = /^[>|][+-]?$/.test(first) ? [] : [first];
		while (at + 1 < lines.length && /^(\s+\S|\s*$)/.test(lines[at + 1] as string)) {
			parts.push((lines[++at] as string).trim());
		}
		const value = parts.filter((part) => part !== "").join(" ");
		const quoted = /^"([\s\S]*)"$/.exec(value) ?? /^'([\s\S]*)'$/.exec(value);
		const plain = (quoted?.[1] ?? value).trim();
		if (plain !== "" && !fields.has(match[1] as string)) fields.set(match[1] as string, plain);
	}
	return { fields, body: (front === null ? text : text.slice(front[0].length)).trim() };
}

/** A skill file: optional front matter with `description:`, then the Markdown body. */
export function parseSkill(name: string, text: string, source: Skill["source"] = "config"): Skill {
	const { fields, body } = frontMatter(text);
	const description = (
		fields.get("description") ??
		body
			.split("\n")
			.find((line) => line.trim() !== "")
			?.replace(/^#+\s*/, "")
			.trim() ??
		name
	)
		.replace(/\s+/g, " ")
		.slice(0, SKILL_DESCRIPTION_MAX);
	return { name, description, body, source, files: [] };
}

/** What `skill_load` returns for a skill: its instructions, then the files that come with it. */
function renderSkill(skill: Skill): string {
	if (skill.files.length === 0) return skill.body;
	return (
		`${skill.body}\n\n---\nFiles that come with this skill:\n${skill.files.map((file) => `- ${file}`).join("\n")}\n` +
		"Read one with skill_load (name and file). To run a script or open a file with your own tools, first copy " +
		`the skill to your computer with skill_copy; the files are then in skills/${skill.name}/.`
	);
}

function dirOf(path: string): string {
	return path.slice(0, path.lastIndexOf("/"));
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

/** The time in a history version's ID (`2026-03-02T23-30-05-000Z`, maybe with `-2`), as an ISO string. */
function versionTime(id: string): string {
	const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(id);
	return match === null ? id : `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
}

/** Record a skill's use: a load (`loaded`, which counts) or a write, both of which restart its unused days. */
async function markUsed(tx: Tx, name: string, now: number, loaded: boolean): Promise<void> {
	const doc = await tx.doc(SkillsDoc);
	doc.skills[name] ??= { lastUsed: new Date(now).toISOString(), uses: 0 };
	const use = doc.skills[name] as SkillUse;
	use.lastUsed = new Date(now).toISOString();
	if (loaded) use.uses++;
	delete use.archivedAt;
}
