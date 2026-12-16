// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Live activity of one conversation, for clients that watch an agent work: `gbot attach` and any WebSocket client of
// `/v1/events?live=1`. pi-durable keeps a live document per conversation (`pi.live`: the run, the partial answer as it
// streams, the tool calls of the current round); this module follows it with `Conversation.watch()` and turns it into
// small JSON frames. See "Watching an agent work" in docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Conversation, EntryRecord, LiveState } from "@earendil-works/pi-durable";

/** The kind of pi-durable's live document, the key of `ConversationView.docs` it is under. */
const LIVE_KIND = "pi.live";

/** One tool call of the current round, as `live` frames show it. */
export interface LiveTool {
	readonly id: string;
	readonly name: string;
	/** `pending`, `running`, `sleeping` or `waiting` (parked, such as a call waiting for the owner's approval), `done`. */
	readonly status: string;
	/** The last few lines of its output while it runs. */
	readonly output?: string;
}

/** The conversation's live state: sent on attach, then whenever it changes. */
export interface LiveFrame {
	readonly type: "live";
	/** A run is under way. */
	readonly busy: boolean;
	/** Tool rounds the run took so far. */
	readonly turns: number;
	/** The answer as it streams, before it is stored. */
	readonly text?: string;
	/** The model is thinking (its thinking is not shown). */
	readonly thinking?: boolean;
	readonly tools: readonly LiveTool[];
	/** A compaction is summarizing older turns. */
	readonly compacting: boolean;
	/** The model request failed; the next attempt is at `at` (ms since the epoch). */
	readonly retry?: { readonly at: number; readonly error: string };
	/** Why the newest run ended without an answer, until the next run starts. */
	readonly failure?: { readonly reason: string; readonly detail?: string };
}

/** One line of what happened, from the entries stored since the client attached. */
export type ActivityItem =
	| { readonly kind: "user"; readonly text: string }
	| { readonly kind: "assistant"; readonly text: string }
	| { readonly kind: "tool_call"; readonly id: string; readonly name: string; readonly args: string }
	| {
			readonly kind: "tool_result";
			readonly id: string;
			readonly name: string;
			readonly text: string;
			readonly isError: boolean;
	  }
	| { readonly kind: "summary"; readonly text: string };

/** New entries, as activity, in the order they were stored. */
export interface ActivityFrame {
	readonly type: "activity";
	readonly items: readonly ActivityItem[];
}

export interface LiveWatchOptions {
	/** Frames go here. */
	readonly send: (frame: LiveFrame | ActivityFrame) => void;
	/** The shortest time between two frames, in ms; changes meanwhile are folded into the next. Default 50. */
	readonly intervalMs?: number;
}

/** Follow `conversation` until the returned function is called. The first frame is its live state now. */
export async function watchLive(conversation: Conversation, options: LiveWatchOptions): Promise<() => Promise<void>> {
	const intervalMs = options.intervalMs ?? 50;
	const controller = new AbortController();
	const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
	const watch = await conversation.watch(context, { min: 1, max: 64 });
	// What the client has: entries up to this one, and the last live frame as JSON.
	let seen = watch.value.entries.at(-1)?.id ?? 0;
	let last = "";
	const publish = (view: typeof watch.value) => {
		const fresh = view.entries.filter((entry) => entry.id > seen);
		if (fresh.length > 0) {
			seen = fresh.at(-1)?.id ?? seen;
			const items = fresh.flatMap(activityOf);
			if (items.length > 0) options.send({ type: "activity", items });
		}
		const frame = liveFrame(view.docs[LIVE_KIND] as LiveState | undefined);
		const json = JSON.stringify(frame);
		if (json !== last) {
			last = json;
			options.send(frame);
		}
	};
	publish(watch.value);
	watch.start(async (call) => {
		if (call.kind !== "value") return;
		publish(call.value);
		// Changes that arrive while this waits are folded into the next call.
		if (intervalMs > 0) await new Promise((done) => setTimeout(done, intervalMs));
	});
	return async () => {
		await watch.stop();
		controller.abort();
	};
}

/** The live frame of a conversation's `pi.live` document. */
export function liveFrame(live: LiveState | undefined): LiveFrame {
	const message = live?.generation?.message as { content?: unknown[] } | undefined;
	let text = "";
	let thinking = false;
	for (const part of message?.content ?? []) {
		const block = part as { type?: string; text?: string };
		if (block.type === "text" && typeof block.text === "string") text += block.text;
		if (block.type === "thinking") thinking = true;
	}
	const retry = live?.generation?.retry;
	const failure = live?.runFailure;
	return {
		type: "live",
		busy: live?.run !== undefined,
		turns: live?.run?.turns ?? 0,
		...(text === "" ? {} : { text }),
		...(thinking && text === "" ? { thinking: true } : {}),
		tools: (live?.tools ?? []).map((slot) => ({
			id: slot.callId,
			name: slot.name,
			status: slot.status,
			...(slot.status === "running" && slot.output ? { output: tail(slot.output, 5) } : {}),
		})),
		compacting: (live?.compactions?.length ?? 0) > 0,
		...(retry === undefined ? {} : { retry: { at: retry.at, error: clip(retry.error, 300) } }),
		...(failure === undefined || live?.run !== undefined
			? {}
			: {
					failure: {
						reason: failure.reason,
						...(failure.detail === undefined ? {} : { detail: clip(failure.detail, 300) }),
					},
				}),
	};
}

/** What an entry adds to the activity: the messages it holds, with tool calls and results cut short. */
export function activityOf(entry: EntryRecord): ActivityItem[] {
	const items: ActivityItem[] = [];
	if (entry.kind === "pi.compaction") return [{ kind: "summary", text: "Older turns were summarized." }];
	for (const message of entry.model ?? []) {
		const { role, content } = message as { role?: string; content?: unknown };
		if (role === "user") {
			const text = textOf(content);
			if (text !== "") items.push({ kind: "user", text });
		} else if (role === "assistant" && Array.isArray(content)) {
			for (const part of content as {
				type?: string;
				text?: string;
				id?: string;
				name?: string;
				arguments?: unknown;
			}[]) {
				if (part.type === "text" && part.text) items.push({ kind: "assistant", text: part.text });
				if (part.type === "toolCall") {
					items.push({
						kind: "tool_call",
						id: String(part.id ?? ""),
						name: String(part.name ?? ""),
						args: clip(JSON.stringify(part.arguments ?? {}), 300),
					});
				}
			}
		} else if (role === "toolResult") {
			const result = message as { toolCallId?: string; toolName?: string; isError?: boolean; content?: unknown };
			items.push({
				kind: "tool_result",
				id: String(result.toolCallId ?? ""),
				name: String(result.toolName ?? ""),
				text: clip(textOf(result.content), 600),
				isError: result.isError === true,
			});
		}
	}
	return items;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) => ((part as { type?: string }).type === "text" ? [(part as { text: string }).text] : []))
		.join("\n");
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}...` : text;
}

function tail(text: string, lines: number): string {
	return text.trimEnd().split("\n").slice(-lines).join("\n");
}
