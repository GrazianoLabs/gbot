// Rollout export: the agent's stored history as NeMo Gym rollout JSONL, one line per turn, built on demand from the
// pi-durable transcript. A turn starts at an input (a message, a batch of messages, or a routine) and holds what the
// agent did until the next input. See "Exporting rollouts" in docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Conversation, EntryRecord, Harness } from "@earendil-works/pi-durable";
import { HelpersDoc } from "./helpers.ts";

export const ROLLOUT_SCHEMA = "gbot-rollout/1";

export interface RolloutOptions {
	/** The agent's name, for `agent_ref`. */
	readonly agent: string;
	/** Only turns whose input arrived at or after this time. */
	readonly since?: Date;
	/** Only turns whose input arrived before this time. */
	readonly until?: Date;
	/** Replace the bodies of emails the agent received, and of emails it sent with `send_email`. Default false. */
	readonly dropEmailBodies?: boolean;
}

type Item = Record<string, unknown>;

/** One turn as a NeMo Gym rollout: the first request's parameters, the response, no reward yet, and gbot's metadata. */
export interface Rollout {
	readonly schema: typeof ROLLOUT_SCHEMA;
	readonly responses_create_params: {
		readonly input: Item[];
		readonly tools: Item[];
		readonly model: string;
		readonly parallel_tool_calls: boolean;
	};
	readonly response: {
		readonly id: string;
		readonly object: "response";
		readonly created_at: number;
		readonly model: string;
		readonly status: "completed" | "incomplete";
		readonly output: Item[];
		readonly usage: {
			readonly input_tokens: number;
			readonly output_tokens: number;
			readonly total_tokens: number;
			readonly input_tokens_details: { readonly cached_tokens: number };
		};
	};
	/** `null` in an export; a case's reward from 0 to 1 in the rollouts an eval run writes. */
	readonly reward: number | null;
	readonly agent_ref: { readonly type: "responses_api_agents"; readonly name: string };
	readonly gbot: {
		readonly agent: string;
		readonly conversation_id: string;
		readonly turn_index: number;
		readonly input_entry_id: number;
		/** `message` (a channel's input, see `channels`), `routine`, or `helper` (a message from the agent to a helper). */
		readonly trigger: "message" | "routine" | "helper";
		/** A helper's turn: the helper, and the agent's turn that sent the message, when it is in the export. */
		readonly helper?: {
			readonly name: string;
			readonly profile: string;
			readonly parent_conversation_id: string;
			readonly parent_turn_index: number | null;
		};
		readonly channels: string[];
		readonly routine?: string;
		readonly started_at: string;
		readonly ended_at: string;
		/** The context the turn started from was a summary of older turns. */
		readonly compacted: boolean;
		readonly requests: {
			readonly model: string;
			readonly finish_reason: string;
			readonly at: string;
			readonly input_tokens: number;
			readonly output_tokens: number;
			readonly cache_read_tokens: number;
			readonly cache_write_tokens: number;
			/** The request's cost in US dollars at the model's catalog price; 0 when unknown. */
			readonly cost_usd: number;
		}[];
		readonly signals: {
			readonly tool_calls: number;
			readonly tool_errors: number;
			/** The turn ended without a final text answer. */
			readonly unanswered: boolean;
			/** A request ended in an error or was aborted. */
			readonly error: boolean;
		};
		readonly email_bodies_dropped: boolean;
	};
}

export interface RolloutExport {
	readonly rollouts: Rollout[];
	/** Turns in the time range that were left out: no request was made for them. */
	readonly skipped: number;
}

const PAGE = 500;
const REMOVED = "[email body removed]";

/** Build rollouts from a conversation's full history, oldest first. */
/**
 * The rollouts of the agent's main conversation, then those of each of its helpers, as their own records: `agent_ref`
 * names `<agent>/<helper>`, and `gbot.helper` links each to the agent's turn that sent it the message.
 */
export async function exportAgentRollouts(
	harness: Harness,
	root: Conversation,
	options: RolloutOptions,
	context: Context = BACKGROUND_CONTEXT,
): Promise<RolloutExport> {
	const main = await exportRollouts(root, options, context);
	const rollouts = [...main.rollouts];
	let skipped = main.skipped;
	const state = await harness.snapshot(HelpersDoc, root.id, context);
	for (const [name, helper] of Object.entries(state?.helpers ?? {})) {
		const conversation = await harness.conversation(helper.conversationId, context);
		if (conversation === undefined) continue;
		const result = await exportRollouts(conversation, { ...options, agent: `${options.agent}/${name}` }, context);
		skipped += result.skipped;
		for (const rollout of result.rollouts) {
			const sentAt = helper.sent[rollout.gbot.turn_index];
			const parent =
				sentAt === undefined
					? undefined
					: main.rollouts.find((turn) => turn.gbot.started_at <= sentAt && sentAt <= turn.gbot.ended_at);
			rollouts.push({
				...rollout,
				gbot: {
					...rollout.gbot,
					trigger: "helper",
					helper: {
						name,
						profile: helper.profile,
						parent_conversation_id: String(root.id),
						parent_turn_index: parent?.gbot.turn_index ?? null,
					},
				},
			});
		}
	}
	return { rollouts, skipped };
}

export async function exportRollouts(
	conversation: Conversation,
	options: RolloutOptions,
	context: Context = BACKGROUND_CONTEXT,
): Promise<RolloutExport> {
	const entries: EntryRecord[] = [];
	let cursor: Parameters<Conversation["entries"]>[2];
	do {
		const page = await conversation.entries({ order: "ascending" }, PAGE, cursor, context);
		entries.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);

	const emailTexts = new Set<string>();
	for (const entry of entries) {
		if (channelsOf(entry).includes("email")) {
			const first = entry.model?.[0];
			if (first?.role === "user") emailTexts.add(plain(first.content));
		}
	}
	const redact = options.dropEmailBodies === true ? (text: string) => redactEmail(text, emailTexts) : identity;

	const starts = entries.flatMap((entry, index) => (isInput(entry) ? [index] : []));
	const rollouts: Rollout[] = [];
	let skipped = 0;
	for (const [turn, start] of starts.entries()) {
		const input = entries[start] as EntryRecord;
		const startedAt = (input.model?.[0] as { timestamp?: number } | undefined)?.timestamp ?? 0;
		if (options.since !== undefined && startedAt < options.since.getTime()) continue;
		if (options.until !== undefined && startedAt >= options.until.getTime()) continue;
		const end = starts[turn + 1] ?? entries.length;
		const turnEntries = entries.slice(start, end);
		const first = turnEntries.findIndex((entry) => entry.kind === "pi.assistant");
		if (first < 0) {
			skipped++;
			continue;
		}
		// The context of the turn's first request: everything up to the entry before its first answer.
		const before = turnEntries[first - 1] as EntryRecord;
		const view = await conversation.context(context, { at: before.id });
		const { instructions, tools } = replaySystem(view.messages);
		const history = view.messages.filter((message) => message.role !== "system");
		const inputItems: Item[] = [
			...(instructions === "" ? [] : [message("developer", instructions)]),
			...history.flatMap((message) => toItems(message, redact, "input")),
		];
		const after = turnEntries.slice(first).flatMap((entry) => entry.model ?? []);
		const output = after
			.filter((message) => message.role !== "system")
			.flatMap((message) => toItems(message, redact, "output"));
		const answers = after.filter((message) => message.role === "assistant") as AssistantLike[];
		const last = answers.at(-1);
		const model = last?.model ?? "";
		const requests = answers.map((answer) => ({
			model: answer.model,
			finish_reason: answer.stopReason,
			at: new Date(answer.timestamp).toISOString(),
			input_tokens: answer.usage?.input ?? 0,
			output_tokens: answer.usage?.output ?? 0,
			cache_read_tokens: answer.usage?.cacheRead ?? 0,
			cache_write_tokens: answer.usage?.cacheWrite ?? 0,
			cost_usd: answer.usage?.cost?.total ?? 0,
		}));
		const results = after.filter((message) => message.role === "toolResult") as { isError?: boolean }[];
		const answered =
			last?.stopReason === "stop" && last.content.some((part) => part.type === "text" && part.text !== "");
		const sum = (pick: (request: (typeof requests)[number]) => number) =>
			requests.reduce((total, request) => total + pick(request), 0);
		const inputTokens = sum(
			(request) => request.input_tokens + request.cache_read_tokens + request.cache_write_tokens,
		);
		const outputTokens = sum((request) => request.output_tokens);
		const endedAt = Math.max(
			...after.map((message) => (message as { timestamp?: number }).timestamp ?? 0),
			startedAt,
		);
		const routine =
			input.kind === "gbot.routine" ? String((input.data as { name?: unknown })?.name ?? "") : undefined;
		rollouts.push({
			schema: ROLLOUT_SCHEMA,
			responses_create_params: {
				input: inputItems,
				tools,
				model,
				parallel_tool_calls: true,
			},
			response: {
				id: `resp_${conversation.id}_${input.id}`,
				object: "response",
				created_at: Math.floor(startedAt / 1000),
				model,
				status: answered ? "completed" : "incomplete",
				output,
				usage: {
					input_tokens: inputTokens,
					output_tokens: outputTokens,
					total_tokens: inputTokens + outputTokens,
					input_tokens_details: { cached_tokens: sum((request) => request.cache_read_tokens) },
				},
			},
			reward: null,
			agent_ref: { type: "responses_api_agents", name: options.agent },
			gbot: {
				agent: options.agent,
				conversation_id: String(conversation.id),
				turn_index: turn,
				input_entry_id: Number(input.id),
				trigger: routine === undefined ? "message" : "routine",
				channels: channelsOf(input),
				...(routine === undefined ? {} : { routine }),
				started_at: new Date(startedAt).toISOString(),
				ended_at: new Date(endedAt).toISOString(),
				compacted: view.head !== undefined && view.head.kind === "pi.compaction",
				requests,
				signals: {
					tool_calls: results.length,
					tool_errors: results.filter((result) => result.isError === true).length,
					unanswered: !answered,
					error: answers.some((answer) => answer.stopReason === "error" || answer.stopReason === "aborted"),
				},
				email_bodies_dropped: options.dropEmailBodies === true,
			},
		});
	}
	return { rollouts, skipped };
}

/** Rollouts as JSONL, one per line. */
export function rolloutLines(rollouts: readonly Rollout[]): string {
	return rollouts.map((rollout) => `${JSON.stringify(rollout)}\n`).join("");
}

type AssistantLike = {
	role: "assistant";
	content: { type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown }[];
	model: string;
	stopReason: string;
	timestamp: number;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
};

/** An input starts a turn: an owner's or a channel's message, or a routine. */
function isInput(entry: EntryRecord): boolean {
	if (entry.kind === "gbot.input" || entry.kind === "gbot.routine" || entry.kind === "pi.user") return true;
	return (
		entry.kind !== "pi.compaction" &&
		entry.kind !== "pi.reset" &&
		entry.model?.[0]?.role === "user" &&
		!entry.kind.startsWith("pi.")
	);
}

function channelsOf(entry: EntryRecord): string[] {
	if (entry.kind === "gbot.routine") return ["routine"];
	const ids = (entry.data as { ids?: unknown } | undefined)?.ids;
	if (!Array.isArray(ids)) return [];
	return [...new Set(ids.map((id) => String(id).split(":")[0] ?? ""))];
}

/** The system prompt and tools in effect after the system messages so far, as pi-ai replays them. */
function replaySystem(messages: readonly Message[]): { instructions: string; tools: Item[] } {
	const content: string[] = [];
	const sections = new Map<string, string>();
	const tools = new Map<string, Item>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		const text = plain(message.content);
		if (text !== "") content.push(text);
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			if (value === null) sections.delete(name);
			else sections.set(name, value);
		}
		for (const tool of message.toolsAdded ?? []) {
			tools.set(tool.name, {
				type: "function",
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				strict: false,
			});
		}
		for (const tool of message.toolsRemoved ?? []) tools.delete((tool as { name: string }).name);
	}
	return { instructions: [...content, ...sections.values()].join("\n\n"), tools: [...tools.values()] };
}

function message(role: "developer" | "user" | "assistant", text: string): Item {
	return {
		type: "message",
		role,
		content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
	};
}

/** A pi-ai message as Responses API items. Thinking is kept in output only; images become a placeholder. */
function toItems(source: Message, redact: (text: string) => string, side: "input" | "output"): Item[] {
	if (source.role === "user") return [message("user", redact(plain(source.content)))];
	if (source.role === "toolResult") {
		return [
			{
				type: "function_call_output",
				call_id: source.toolCallId,
				output: redact(plain(source.content)),
				...(source.isError ? { status: "incomplete" } : {}),
			},
		];
	}
	if (source.role !== "assistant") return [];
	const items: Item[] = [];
	for (const part of source.content) {
		if (part.type === "thinking") {
			if (side === "output" && part.thinking) {
				items.push({ type: "reasoning", summary: [{ type: "summary_text", text: part.thinking }] });
			}
		} else if (part.type === "text") {
			if (part.text !== "") items.push(message("assistant", part.text));
		} else if (part.type === "toolCall") {
			const args =
				part.name === "send_email" && redact !== identity && typeof part.arguments.text === "string"
					? { ...part.arguments, text: REMOVED }
					: part.arguments;
			items.push({ type: "function_call", call_id: part.id, name: part.name, arguments: JSON.stringify(args) });
		}
	}
	return items;
}

const identity = (text: string) => text;

function plain(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: { type?: string; text?: string }) =>
			part.type === "text" ? (part.text ?? "") : part.type === "image" ? "[image]" : "",
		)
		.join("");
}

/**
 * An owner's email keeps its `Subject:` line; a reply from someone the agent emailed keeps its framing and subject;
 * the bodies go. Other text is unchanged.
 */
export function redactEmail(text: string, emailTexts: ReadonlySet<string>): string {
	let out = text.replace(
		/<untrusted-email>\n(Subject: [^\n]*)\n[\s\S]*?<\/untrusted-email>/g,
		(_match, subject: string) => `<untrusted-email>\n${subject}\n\n${REMOVED}\n</untrusted-email>`,
	);
	if (emailTexts.has(text) && out === text) {
		const subjects = text.split("\n").filter((line) => line.startsWith("Subject: "));
		out = [...subjects, REMOVED].join("\n\n");
	}
	return out;
}
