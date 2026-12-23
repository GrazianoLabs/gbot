// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Context management: when the agent's context fills up, older turns are summarized (by Haiku unless the config names
// another model) and the last turns stay word for word; long tool output goes to a file, and the model gets a preview
// and an `output_read` tool. Full history stays in the agent's storage. See "Context and compaction" in
// docs/PROGRAMMERS_MANUAL.md.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	CompactionTask,
	type ContextView,
	defineExtension,
	defineTool,
	type Extension,
	type HarnessSettings,
	hook,
	type ModelRef,
	ToolTask,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { AgentHost } from "./agent-host.ts";
import type { JobCompletion } from "./generation-routing.ts";

/** How the agent's context is kept in bounds. Set as `compaction` in the config; `false` turns it off. */
export interface CompactionSettings {
	/** Start compacting when the context reaches this share of the model's window. Default 0.7. */
	readonly at?: number;
	/** How many of the latest turns (an input and what the agent did with it) stay word for word. Default 10. */
	readonly keepTurns?: number;
	/**
	 * The model that writes the summary. Default Claude Haiku 5.5; `null` uses the agent's own model. When the model
	 * is not available, the agent's own model summarizes.
	 */
	readonly model?: ModelRef | null;
	/**
	 * Roughly how much of the latest context stays verbatim, tool calls and results included. Default a tenth of the
	 * window, at most 20000 tokens.
	 */
	readonly keepRecentTokens?: number;
	/** Room kept free for the answer: above `window - reserveTokens` the next request waits for a summary. Default 16384. */
	readonly reserveTokens?: number;
	/** Tool output longer than this many bytes goes to a file; the model sees a preview. Default 8192; 0 keeps it all. */
	readonly offloadBytes?: number;
}

export const DEFAULT_SUMMARY_MODEL: ModelRef = { provider: "anthropic", modelId: "claude-haiku-5-5" };

export interface CompactionOptions extends CompactionSettings {
	readonly routeJob?: JobCompletion;
	/** Where long tool output is written, one file per call. */
	readonly outputs: string;
	readonly onLog?: (line: string) => void;
}

const SUMMARY_SYSTEM =
	"You summarize a conversation between a user and an AI agent so the agent can continue without it. Do not continue " +
	"the conversation and do not answer anything in it. Output only the summary.";
const SUMMARY_PROMPT = `The text above is the older part of the agent's conversation. Write a summary the agent will read instead of it. If it starts with an earlier summary, keep that summary's facts and fold the newer messages in.

Use these headings:

## Goals
## People and preferences
## Done
## In progress
## Decisions
## Facts to keep
(names, addresses, dates, numbers, file paths, ids, error messages, exactly as written)

Keep each part short.`;
/** Longest text of one tool result the summarizer reads, and of one message kept word for word. */
const SNIPPET = 2000;
const PREVIEW_HEAD = 1500;
const PREVIEW_TAIL = 500;
const READ_LINES = 200;

/**
 * Compaction settings for pi-durable and the hooks that apply gbot's policy. Make one, pass `settings()` and
 * `extension` to the agent's host, and `attach()` the open host.
 */
export class Compaction {
	readonly extension: Extension;
	private readonly options: CompactionOptions;
	private host?: AgentHost;

	constructor(options: CompactionOptions) {
		this.options = options;
		const at = options.at ?? 0.7;
		if (!(Number.isFinite(at) && at > 0 && at < 1)) throw new TypeError("compaction.at must be between 0 and 1");
		for (const [name, value] of [
			["keepTurns", options.keepTurns],
			["reserveTokens", options.reserveTokens],
			["keepRecentTokens", options.keepRecentTokens],
			["offloadBytes", options.offloadBytes],
		] as const) {
			if (value !== undefined && !(Number.isInteger(value) && value >= 0)) {
				throw new TypeError(`compaction.${name} must be a whole number, 0 or more`);
			}
		}
		const offloadBytes = options.offloadBytes ?? 8192;
		this.extension = defineExtension({
			name: "gbot.compaction",
			hooks: [
				hook(CompactionTask, {
					beforeCompact: async (compaction, api, context) => {
						const complete = this.options.routeJob?.("compaction", api, context);
						const summary = await this.summarize(compaction, api.models, api.conversationId, context, complete);
						return summary === undefined
							? complete
								? { kind: "decline" }
								: undefined
							: { kind: "summary", summary };
					},
				}),
				...(offloadBytes === 0
					? []
					: [
							hook(ToolTask, {
								afterTool: async (call, result, api) => {
									// A nested call's result goes to the program that made it, not to the model.
									if (call.parent !== undefined || call.name === "output_read") return undefined;
									const output = result.output;
									if (output === undefined) return undefined;
									const text = output.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
									const bytes = Buffer.byteLength(text);
									if (bytes <= offloadBytes) return undefined;
									const id = outputId(String(api.taskId));
									await mkdir(this.options.outputs, { recursive: true });
									await writeFile(join(this.options.outputs, `${id}.txt`), text, { mode: 0o600 });
									this.options.onLog?.(`compaction: offloaded ${bytes} bytes of ${call.name} output as ${id}`);
									return {
										...result,
										output: [
											{ type: "text" as const, text: preview(text, id, bytes) },
											...output.filter((part) => part.type !== "text"),
										],
									};
								},
							}),
						]),
			],
			tools:
				offloadBytes === 0
					? []
					: [
							defineTool({
								name: "output_read",
								description:
									"Read tool output that was too long to show in full and was saved under an output id. Read " +
									"it in parts by line, or keep only the lines that match a regular expression.",
								parameters: Type.Object({
									id: Type.String({ description: "The output id from the preview, such as o1a2b3c4d5e6." }),
									from_line: Type.Optional(Type.Integer({ minimum: 1, description: "First line, from 1." })),
									lines: Type.Optional(
										Type.Integer({ minimum: 1, description: `How many lines. Default ${READ_LINES}.` }),
									),
									grep: Type.Optional(
										Type.String({
											description: "Only lines matching this regular expression, case-insensitive.",
										}),
									),
								}),
								replay: "safe",
								execute: async (args) => {
									if (!/^o[0-9a-f]{12}$/.test(args.id))
										return error(`${JSON.stringify(args.id)} is not an output id.`);
									const text = await readFile(join(this.options.outputs, `${args.id}.txt`), "utf8").catch(
										() => undefined,
									);
									if (text === undefined) return error(`No output ${args.id}.`);
									let lines = text.split("\n").map((line, index) => ({ line, number: index + 1 }));
									if (args.grep !== undefined) {
										let pattern: RegExp;
										try {
											pattern = new RegExp(args.grep, "i");
										} catch (cause) {
											return error(`Bad regular expression: ${(cause as Error).message}`);
										}
										lines = lines.filter(({ line }) => pattern.test(line));
									}
									const from = (args.from_line ?? 1) - 1;
									const start =
										args.grep === undefined ? from : lines.findIndex(({ number }) => number > from);
									const page: string[] = [];
									let size = 0;
									let next: number | undefined;
									for (const { line, number } of lines.slice(
										Math.max(0, start),
										Math.max(0, start) + (args.lines ?? READ_LINES),
									)) {
										const row = `${number}: ${line}`;
										if (size + row.length > offloadBytes && page.length > 0) {
											next = number;
											break;
										}
										page.push(row.length > offloadBytes ? `${row.slice(0, offloadBytes)}…` : row);
										size += row.length + 1;
									}
									const total = text.split("\n").length;
									const more =
										next !== undefined ? `\n[More from line ${next}.]` : page.length === 0 ? "No lines." : "";
									return {
										output: [
											{ type: "text" as const, text: `${page.join("\n")}${more}\n[${total} lines in all.]` },
										],
									};
								},
							}),
						],
		});
	}

	/** pi-durable's compaction settings for an agent on `model`: the 70% threshold, as a background compaction. */
	settings(model: ModelRef, models: Models): NonNullable<HarnessSettings["compaction"]> {
		const reserveTokens = this.options.reserveTokens ?? 16384;
		const window = models.getModel(model.provider, model.modelId)?.contextWindow;
		if (window === undefined || window <= 0) return { reserveTokens };
		const start = Math.floor((this.options.at ?? 0.7) * window);
		// pi-durable starts a background compaction `backgroundTokens` below its blocking threshold; the agent keeps
		// working, on a warm cache, until the summary is placed at the next turn boundary.
		const backgroundTokens = Math.max(0, window - reserveTokens - start);
		// What pi-durable keeps verbatim by size; the summary carries the rest of the last `keepTurns` turns.
		const keepRecentTokens = this.options.keepRecentTokens ?? Math.min(20_000, Math.floor(window / 10));
		const policy = { reserveTokens, backgroundTokens, keepRecentTokens };
		return { ...policy, modelOverrides: { [`${model.provider}/${model.modelId}`]: policy } };
	}

	/** Bind to the open host, whose root conversation is the one gbot summarizes with its own policy. */
	attach(host: AgentHost): void {
		this.host = host;
	}

	/** Summarize now, with optional instructions for the summary. Resolves once the compaction is admitted. */
	async compact(instructions?: string, context: Context = BACKGROUND_CONTEXT): Promise<string> {
		const host = this.host;
		if (host === undefined) throw new Error("compaction: attach() the host first");
		return String(await host.root.compact(instructions, context));
	}

	/**
	 * The summary for a compaction: the summarizer's text, then the latest turns that pi-durable's cut would drop, word
	 * for word, so the last `keepTurns` turns always stay. `undefined` lets pi-durable summarize with the agent's model.
	 */
	private async summarize(
		compaction: {
			readonly messages: readonly Message[];
			readonly firstKept: unknown;
			readonly instructions?: string;
		},
		models: Models,
		conversationId: unknown,
		context: Context,
		complete?: Models["completeSimple"],
	): Promise<string | undefined> {
		const host = this.host;
		const conversation = host?.main(conversationId);
		if (host === undefined || conversation === undefined) return undefined;
		const ref = this.options.model === undefined ? DEFAULT_SUMMARY_MODEL : this.options.model;
		const view = await conversation.context(context);
		const carried = carriedTurns(view, compaction.firstKept, this.options.keepTurns ?? 10);
		const own = host.agent.model;
		const candidates = [...(ref === null ? [] : [ref]), own].filter(
			(candidate, index, all) =>
				all.findIndex((other) => other.provider === candidate.provider && other.modelId === candidate.modelId) ===
				index,
		);
		const focus = compaction.instructions === undefined ? "" : `\n\nAlso: ${compaction.instructions}`;
		const prompt = `<conversation>\n${transcriptText(compaction.messages)}\n</conversation>\n\n${SUMMARY_PROMPT}${focus}`;
		let summary: string | undefined;
		let used: ModelRef | undefined;
		for (const candidate of complete ? candidates.slice(0, 1) : candidates) {
			const model = models.getModel(candidate.provider, candidate.modelId);
			if (model === undefined) continue;
			const now = Date.now();
			try {
				const message = await (complete ?? models.completeSimple.bind(models))(
					model,
					{
						messages: [
							{ role: "system", content: SUMMARY_SYSTEM, timestamp: now } as unknown as Message,
							{ role: "user", content: [{ type: "text", text: prompt }], timestamp: now },
						],
					},
					{ maxTokens: 8192, cacheRetention: "none", signal: context.abortSignal },
				);
				const text = message.content
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join("\n")
					.trim();
				if (message.stopReason === "stop" && text.length > 0) {
					summary = text;
					used = { provider: message.provider, modelId: message.model };
					break;
				}
				this.options.onLog?.(
					`compaction: ${candidate.modelId} did not summarize (${message.errorMessage ?? message.stopReason})`,
				);
			} catch (cause) {
				this.options.onLog?.(`compaction: ${candidate.modelId} did not summarize (${(cause as Error).message})`);
			}
		}
		// pi-durable then summarizes with the agent's model, retrying with backoff.
		if (summary === undefined) return undefined;
		this.options.onLog?.(
			`compaction: summarized ${compaction.messages.length} messages with ${used?.modelId}` +
				(carried.length > 0 ? `, kept ${carried.length} turns word for word` : ""),
		);
		return carried.length === 0 ? summary : `${summary}\n\n${CARRIED}${carried.join("\n\n")}`;
	}
}

/**
 * The turns before `firstKept` that are among the last `keepTurns`, as text: what the user said and what the agent
 * answered, without tool calls. A turn starts at a user message.
 */
export function carriedTurns(view: ContextView, firstKept: unknown, keepTurns: number): string[] {
	const cut = view.entries.findIndex((entry) => entry.id === firstKept);
	if (cut < 0) return [];
	const start = view.head === undefined ? 0 : 1;
	const isTurn = (index: number) => view.contributions[index]?.[0]?.role === "user";
	let kept = 0;
	for (let index = cut; index < view.entries.length; index++) if (isTurn(index)) kept++;
	let missing = keepTurns - kept;
	const turns: string[] = [];
	let lines: string[] = [];
	for (let index = cut - 1; index >= start && missing > 0; index--) {
		const text = (view.contributions[index] ?? []).flatMap(messageLine);
		lines = [...text, ...lines];
		if (isTurn(index)) {
			turns.unshift(lines.join("\n"));
			lines = [];
			missing--;
		}
	}
	// Turns an earlier compaction already carried live on only in its summary: take the newest of those, word for word.
	if (missing > 0 && view.head !== undefined) {
		const earlier = (view.contributions[0] ?? []).map((message) => textOf(message.content)).join("\n");
		const at = earlier.lastIndexOf(CARRIED);
		if (at >= 0) {
			const section = earlier.slice(at + CARRIED.length).replace(/\s*<\/summary>[\s\S]*$/, "");
			const previous = section.split(/\n\n(?=User: )/).filter((turn) => turn.trim().length > 0);
			turns.unshift(...previous.slice(-missing));
		}
	}
	return turns.filter((turn) => turn.length > 0);
}

/** The heading of the turns a summary carries word for word. */
const CARRIED = "## Latest turns, word for word\n\n";

/** A conversation as plain text for the summarizer: text, tool calls, and tool results cut to 2000 characters. */
export function transcriptText(messages: readonly Message[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "user") parts.push(`[User]: ${textOf(message.content)}`);
		else if (message.role === "assistant") {
			const text = textOf(message.content);
			if (text.length > 0) parts.push(`[Agent]: ${text}`);
			for (const part of message.content) {
				if (part.type === "toolCall")
					parts.push(`[Agent called ${part.name}]: ${clip(JSON.stringify(part.arguments))}`);
			}
		} else if (message.role === "toolResult") {
			parts.push(
				`[Result of ${message.toolName}${message.isError ? ", an error" : ""}]: ${clip(textOf(message.content))}`,
			);
		}
	}
	return parts.join("\n\n");
}

function messageLine(message: Message): string[] {
	if (message.role === "user") return [`User: ${clip(textOf(message.content))}`];
	if (message.role === "assistant") {
		const text = textOf(message.content);
		return text.length === 0 ? [] : [`Agent: ${clip(text)}`];
	}
	return [];
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part: { type?: string; text?: string }) =>
			part.type === "text" ? [part.text ?? ""] : part.type === "image" ? ["[image]"] : [],
		)
		.join("\n")
		.trim();
}

function clip(text: string): string {
	return text.length <= SNIPPET ? text : `${text.slice(0, SNIPPET)}… [${text.length - SNIPPET} more characters]`;
}

/** The output id of a tool call: stable across a rerun of the same call. */
export function outputId(taskId: string): string {
	return `o${createHash("sha256").update(taskId).digest("hex").slice(0, 12)}`;
}

function preview(text: string, id: string, bytes: number): string {
	const lines = text.split("\n").length;
	return (
		`${text.slice(0, PREVIEW_HEAD)}\n…\n${text.slice(-PREVIEW_TAIL)}\n` +
		`[This output was ${bytes} bytes, ${lines} lines; only its start and end are shown. It is saved as ${id}: ` +
		"read the rest with output_read.]"
	);
}

function error(text: string) {
	return { output: [{ type: "text" as const, text }], isError: true };
}
