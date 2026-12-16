// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A cap on what one turn may do. A turn is the work from an input to its answer: a model request, the tools it calls,
// the next request, and so on. Nothing in pi-durable bounds that loop, so a model that keeps calling tools keeps
// spending. `limits` ends such a turn: the input settles `unanswered` with reason `step_limit` or `tool_call_limit`,
// and the transcript keeps a `gbot.limit` entry saying which. See "Turn limits" in docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	defineExtension,
	type EntryId,
	type EntryRecord,
	type Extension,
	GenerationTask,
	type HookApi,
	hook,
	LiveDoc,
	type SubmissionId,
	ToolTask,
} from "@earendil-works/pi-durable";
import type { AgentHost } from "./agent-host.ts";

/** What one turn may do before gbot ends it unanswered. Each limit is off unless set. */
export interface TurnLimits {
	/**
	 * Model requests a turn may make. A turn whose last allowed request still asks for tools ends there: those calls are
	 * not run, and the input is `unanswered` with reason `step_limit`.
	 */
	readonly maxSteps?: number;
	/**
	 * Tool calls a turn may make, over all its requests. A request whose calls would pass the limit ends the turn: none
	 * of that request's calls is run, and the input is `unanswered` with reason `tool_call_limit`.
	 */
	readonly maxToolCalls?: number;
}

export type LimitReason = "step_limit" | "tool_call_limit";

/** The entry gbot writes into a conversation when a limit ends a turn there. */
export const LIMIT_ENTRY = "gbot.limit";

/** The data of a `gbot.limit` entry. */
export type LimitRecord = {
	readonly reason: LimitReason;
	/** The limit that was reached. */
	readonly limit: number;
	/** Model requests the turn made, the one that reached the limit included. */
	readonly steps: number;
	/** Tool calls the turn's requests asked for, those that were not run included. */
	readonly toolCalls: number;
	/** The inputs the turn was answering. */
	readonly inputs: number[];
};

/** How long a hook waits for the run it ended to be told, before it lets the tool hook refuse the calls instead. */
const ABORT_WAIT_MS = 10_000;
const PAGE = 200;

/** Reject limits that would not work, with a message naming the field. */
export function validateLimits(limits: TurnLimits, where: string): void {
	if (limits === null || typeof limits !== "object") throw new TypeError(`${where}: \`limits\` must be an object`);
	for (const field of ["maxSteps", "maxToolCalls"] as const) {
		const value = limits[field];
		if (value !== undefined && !(Number.isInteger(value) && value >= 1)) {
			throw new TypeError(`${where}: \`limits.${field}\` must be a whole number, 1 or more`);
		}
	}
}

/** One line on why a limit ended a turn, as the message's `detail`. */
export function limitDetail(record: Pick<LimitRecord, "reason" | "limit">): string {
	return record.reason === "step_limit"
		? `the turn made its ${record.limit} model request${record.limit === 1 ? "" : "s"} without a final answer`
		: `the turn asked for more than its ${record.limit} tool call${record.limit === 1 ? "" : "s"}`;
}

/**
 * The limit that ended the run of one input, if one did: the `gbot.limit` entry written after the input's own entry
 * that names it. `undefined` for an input that was aborted for another reason.
 */
export async function limitFor(
	conversation: Pick<Conversation, "entries">,
	input: EntryId,
	submission: SubmissionId,
	context: Context = BACKGROUND_CONTEXT,
): Promise<LimitRecord | undefined> {
	let cursor: Parameters<Conversation["entries"]>[2];
	for (let pages = 0; pages < 10; pages++) {
		const page = await conversation.entries({ minEntryId: input, order: "ascending" }, PAGE, cursor, context);
		for (const entry of page.items) {
			if (entry.kind !== LIMIT_ENTRY) continue;
			const record = entry.data as LimitRecord | undefined;
			if (record?.inputs?.includes(Number(submission))) return record;
		}
		if (page.next === undefined) return undefined;
		cursor = page.next;
	}
	return undefined;
}

interface Progress {
	readonly inputs: readonly SubmissionId[];
	/** Model requests of the run that came back with an answer or with tool calls. */
	readonly steps: number;
	readonly toolCalls: number;
	/** A limit already ended this run: its entry is in the transcript. */
	readonly ended: boolean;
}

/**
 * The turn limits of one agent. Make one, pass `limits.extension` to the agent, and `attach()` the open host. The
 * counts are read from the transcript at every request, so they hold across a restart in the middle of a turn.
 */
export class Limits {
	readonly extension: Extension;
	readonly settings: TurnLimits;
	private host?: AgentHost;
	private readonly onLog: ((line: string) => void) | undefined;
	/** Runs a limit ended, by conversation: the run's first input. Their tool calls are refused until the run is over. */
	private readonly ended = new Map<ConversationId, SubmissionId>();
	/** Where each conversation's current run starts in its transcript, so a request reads only the run's entries. */
	private readonly starts = new Map<ConversationId, { readonly first: SubmissionId; readonly entry: EntryId }>();

	constructor(settings: TurnLimits, options: { readonly onLog?: (line: string) => void } = {}) {
		validateLimits(settings, "limits");
		this.settings = settings;
		this.onLog = options.onLog;
		const active = settings.maxSteps !== undefined || settings.maxToolCalls !== undefined;
		this.extension = defineExtension({
			name: "gbot.limits",
			hooks: !active
				? []
				: [
						hook(GenerationTask, {
							// A request the turn has no room for is never sent.
							beforeRequest: async (_request, api, context) => {
								const progress = await this.progress(api, context);
								if (progress === undefined) return undefined;
								const reason = this.over(progress.steps + 1, progress.toolCalls);
								if (reason !== undefined) await this.end(api, context, reason, progress, 0);
								return undefined;
							},
							// A response that asks for tools the turn has no room for: end the turn before any of them runs.
							afterResponse: async (message, api, context) => {
								if (message.stopReason !== "toolUse") return;
								const calls = message.content.filter((part) => part.type === "toolCall").length;
								if (calls === 0) return;
								const progress = await this.progress(api, context);
								if (progress === undefined) return;
								const steps = progress.steps + 1;
								// After this request the turn needs another one to answer.
								const reason = this.over(steps + 1, progress.toolCalls + calls);
								if (reason !== undefined) await this.end(api, context, reason, { ...progress, steps }, calls);
							},
						}),
						hook(ToolTask, {
							// The calls of a run a limit ended, should any start before the run is told.
							beforeTool: async (call, api, context) => {
								const first = this.ended.get(api.conversationId);
								if (first === undefined) return undefined;
								const live = await api.snapshot(LiveDoc, api.conversationId, context);
								if (live?.run?.inputs[0] !== first) {
									this.ended.delete(api.conversationId);
									return undefined;
								}
								return { block: `${call.name} was not run: the turn reached its limit.` };
							},
						}),
					],
		});
	}

	/** Bind to the open host. */
	attach(host: AgentHost): void {
		this.host = host;
	}

	/** The limit a turn with this many requests and tool calls is over, if any. */
	private over(steps: number, toolCalls: number): LimitReason | undefined {
		const { maxSteps, maxToolCalls } = this.settings;
		if (maxSteps !== undefined && steps > maxSteps) return "step_limit";
		if (maxToolCalls !== undefined && toolCalls > maxToolCalls) return "tool_call_limit";
		return undefined;
	}

	/** What the conversation's current run has done so far, from its transcript. */
	private async progress(api: HookApi, context: Context): Promise<Progress | undefined> {
		const host = this.host;
		if (host === undefined) return undefined;
		const id = api.conversationId;
		const inputs = (await api.snapshot(LiveDoc, id, context))?.run?.inputs;
		const first = inputs?.[0];
		if (inputs === undefined || first === undefined) return undefined;
		let start = this.starts.get(id);
		if (start?.first !== first) {
			const submission = await host.harness.submission(first, context);
			const entry = (await submission?.status(context))?.entry;
			if (entry === undefined) return undefined;
			start = { first, entry };
			this.starts.set(id, start);
			if (this.starts.size > 5000) this.starts.delete(this.starts.keys().next().value as ConversationId);
		}
		const conversation = host.main(id) ?? (await host.harness.conversation(id, context));
		if (conversation === undefined) return undefined;
		let steps = 0;
		let toolCalls = 0;
		let ended = false;
		let cursor: Parameters<Conversation["entries"]>[2];
		for (;;) {
			const page = await conversation.entries(
				{ minEntryId: start.entry, order: "ascending" },
				PAGE,
				cursor,
				context,
			);
			for (const entry of page.items) {
				if (entry.kind === LIMIT_ENTRY) ended = true;
				const calls = requestCalls(entry);
				if (calls === undefined) continue;
				steps++;
				toolCalls += calls;
			}
			if (page.next === undefined) break;
			cursor = page.next;
		}
		return { inputs: [...inputs], steps, toolCalls, ended };
	}

	/**
	 * End the run this hook's generation belongs to: record why, abort the generation, and hold the hook until the
	 * generation is told, so that it neither sends the request nor starts the calls.
	 */
	private async end(
		api: HookApi,
		context: Context,
		reason: LimitReason,
		progress: Progress,
		calls: number,
	): Promise<void> {
		const host = this.host;
		const first = progress.inputs[0];
		if (host === undefined || first === undefined) return;
		const id = api.conversationId;
		this.ended.set(id, first);
		const limit = (reason === "step_limit" ? this.settings.maxSteps : this.settings.maxToolCalls) as number;
		if (!progress.ended) {
			const record: LimitRecord = {
				reason,
				limit,
				steps: progress.steps,
				toolCalls: progress.toolCalls + calls,
				inputs: progress.inputs.map(Number),
			};
			const conversation = host.main(id) ?? (await host.harness.conversation(id, context));
			// An entry of kind and data only is appended at once, also in the middle of a run.
			await conversation?.submit({ type: "write", entry: { kind: LIMIT_ENTRY, data: record } }, context);
			this.onLog?.(`limits: conversation ${id}: ${limitDetail(record)}; the turn is ended`);
		}
		const signal = (api as { signal?: AbortSignal }).signal ?? context.abortSignal;
		// Not awaited: aborting joins this very invocation, which ends only once this hook returns.
		void host.harness.abortTask(api.taskId, BACKGROUND_CONTEXT).catch((error: unknown) => {
			this.onLog?.(`limits: could not end the turn: ${error instanceof Error ? error.message : String(error)}`);
		});
		await aborted(signal);
	}
}

/** The tool calls of one model request, or `undefined` for an entry that is not a request that came back. */
function requestCalls(entry: EntryRecord): number | undefined {
	if (entry.kind !== "pi.assistant") return undefined;
	const message = entry.model?.[0] as { stopReason?: string; content?: { type?: string }[] } | undefined;
	// Failed and aborted attempts are not steps: pi-durable's retry policy bounds them.
	if (message?.stopReason !== "toolUse" && message?.stopReason !== "stop" && message?.stopReason !== "length") {
		return undefined;
	}
	return (message.content ?? []).filter((part) => part?.type === "toolCall").length;
}

/** Resolves once `signal` aborts, or after `ABORT_WAIT_MS` without it. */
function aborted(signal: AbortSignal | undefined): Promise<void> {
	if (signal === undefined || signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(done, ABORT_WAIT_MS);
		timer.unref();
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}
