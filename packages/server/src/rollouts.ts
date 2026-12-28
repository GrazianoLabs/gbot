// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Rollout export: the agent's stored history as NeMo Gym rollout JSONL, one line per turn, built on demand from the
// pi-durable transcript. A turn starts at an input (a message, a batch of messages, or a routine) and holds what the
// agent did until the next input. See "Exporting rollouts" in docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Conversation, EntryRecord, Harness } from "@earendil-works/pi-durable";
import { definitionRevision, SAMPLING_ENTRY, type StoredSampling, type TurnDefinition } from "./definition.ts";
import { FeedbackDoc, type RewardInfo, rewardOf, signalsForTurn, type TurnFeedback } from "./feedback.ts";
import { HelpersDoc } from "./helpers.ts";
import { LIMIT_ENTRY, type LimitReason, type LimitRecord } from "./limits.ts";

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
	/** The feedback on the turns, which becomes their `reward`; `exportAgentRollouts()` reads the agent's own. */
	readonly feedback?: readonly TurnFeedback[];
	/** The agent's definitions (`AgentHost.definitions`), for the label of each turn's `gbot.definition`. */
	readonly definitions?: readonly { readonly revision: string; readonly label?: string }[];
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
		/** The agent's sampling settings then, when it had these two: see `gbot.sampling` for all of them. */
		readonly temperature?: number;
		readonly max_output_tokens?: number;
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
	/**
	 * From 0 to 1: in an export, from the feedback on the turn (`gbot.reward` says which), else `null`; in the
	 * rollouts an eval run writes, the case's reward.
	 */
	readonly reward: number | null;
	readonly agent_ref: { readonly type: "responses_api_agents"; readonly name: string };
	readonly gbot: {
		readonly agent: string;
		readonly conversation_id: string;
		/** The user whose conversation this is, for an agent with `users`. */
		readonly user?: string;
		/** The chat this turn is in, for a chat beside the main one (see `Chats`); absent for the main chat. */
		readonly chat?: string;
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
		/** The router's IDs of the messages the turn answered, such as `telegram:4711`. */
		readonly message_ids?: string[];
		readonly routine?: string;
		readonly started_at: string;
		readonly ended_at: string;
		/** The context the turn started from was a summary of older turns. */
		readonly compacted: boolean;
		readonly requests: {
			readonly model: string;
			/** The model version the provider says answered, when it says. */
			readonly response_model?: string;
			/** How much the model was asked to think, in the provider's own words when it has them. */
			readonly thinking_level?: string;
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
		/**
		 * The definition the turn ran on, read from the turn itself: the revision of its last request's model and of the
		 * instructions in its prompt then. `mixed` when an earlier request of the turn ran on another.
		 */
		readonly definition?: TurnDefinition;
		/**
		 * The sampling settings the turn's last request was sent with, when the agent had any: read from the
		 * `gbot.sampling` entries of the transcript, which say from where on each setting held.
		 */
		readonly sampling?: StoredSampling;
		/** The turn limit that ended the turn unanswered, when one did: see `TurnLimits`. */
		readonly limit?: { readonly reason: LimitReason; readonly limit: number };
		/** In the rollouts an eval run writes: the suite, case and sample the turn belongs to. */
		readonly eval?: { readonly suite: string; readonly case: string; readonly sample: number };
		/** Where an exported turn's reward came from, and the signals behind it; absent when it has none. */
		readonly reward?: RewardInfo;
	};
}

export interface RolloutExport {
	readonly rollouts: Rollout[];
	/** Turns in the time range that were left out: no request was made for them. */
	readonly skipped: number;
}

const PAGE = 500;
const REMOVED = "[email body removed]";

/** A chat beside the main one, for `exportAgentRollouts()`: with `users`, the first owner's. */
export interface ChatConversation {
	readonly chat: string;
	readonly conversation: Conversation;
	readonly user?: string;
}

/** A user's own conversation, for `exportAgentRollouts()`. */
export interface UserConversation {
	readonly user: string;
	readonly conversation: Conversation;
}

/**
 * The rollouts of the agent's main conversation, then those of each of its helpers, as their own records: `agent_ref`
 * names `<agent>/<helper>`, and `gbot.helper` links each to the agent's turn that sent it the message. With `users`,
 * each user's conversation and its helpers follow, each rollout naming its user in `gbot.user`. The chats beside the main
 * one come last, each rollout naming its chat in `gbot.chat`.
 */
export async function exportAgentRollouts(
	harness: Harness,
	root: Conversation,
	options: RolloutOptions & {
		/** The users' conversations: the first owner's is `root`. */
		readonly users?: readonly UserConversation[];
		/** Only this user's turns. */
		readonly user?: string;
		/** Leave out these users' turns, such as someone who opted out of training data. */
		readonly excludeUsers?: readonly string[];
		/** The chats beside the main one. */
		readonly chats?: readonly ChatConversation[];
		/** Only this chat's turns: `main`, or a chat's ID. */
		readonly chat?: string;
	},
	context: Context = BACKGROUND_CONTEXT,
): Promise<RolloutExport> {
	const feedback = options.feedback ?? Object.values((await harness.snapshot(FeedbackDoc, context))?.turns ?? {});
	const mains: { user?: string; chat?: string; conversation: Conversation }[] = [
		...(options.users === undefined || options.users.length === 0 ? [{ conversation: root }] : options.users),
		...(options.chats ?? []),
	];
	const rollouts: Rollout[] = [];
	let skipped = 0;
	for (const { user, chat, conversation } of mains) {
		if (options.user !== undefined && user !== options.user) continue;
		if (user !== undefined && options.excludeUsers?.includes(user)) continue;
		if (options.chat !== undefined && (chat ?? "main") !== options.chat) continue;
		const result = await conversationRollouts(harness, conversation, { ...options, feedback }, context);
		skipped += result.skipped;
		rollouts.push(
			...(user === undefined && chat === undefined
				? result.rollouts
				: result.rollouts.map((rollout) => ({
						...rollout,
						gbot: {
							...rollout.gbot,
							...(user === undefined ? {} : { user }),
							...(chat === undefined ? {} : { chat }),
						},
					}))),
		);
	}
	return { rollouts, skipped };
}

/** One main conversation's rollouts, then its helpers'. */
async function conversationRollouts(
	harness: Harness,
	root: Conversation,
	options: RolloutOptions,
	context: Context,
): Promise<RolloutExport> {
	const main = await exportRollouts(root, options, context);
	const rollouts = [...main.rollouts];
	let skipped = main.skipped;
	const state = await harness.snapshot(HelpersDoc, root.id, context);
	for (const [name, helper] of Object.entries(state?.helpers ?? {})) {
		const conversation = await harness.conversation(helper.conversationId, context);
		if (conversation === undefined) continue;
		const result = await exportRollouts(
			conversation,
			{ ...options, agent: `${options.agent}/${name}`, feedback: [] },
			context,
		);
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

/** Build rollouts from a conversation's full history, oldest first. */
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

	// The sampling settings in force at each entry: what the last `gbot.sampling` entry before it says.
	let inForce: StoredSampling | undefined;
	const samplingAt = entries.map((entry) => {
		if (entry.kind === SAMPLING_ENTRY) {
			inForce = (entry.data as { sampling?: StoredSampling | null } | undefined)?.sampling ?? undefined;
		}
		return inForce;
	});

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
		const { instructions, sections, tools } = replaySystem(view.messages);
		const history = view.messages.filter((message) => message.role !== "system");
		const inputItems: Item[] = [
			...(instructions === "" ? [] : [message("developer", instructions)]),
			...history.flatMap((message) => toItems(message, redact, "input")),
		];
		const after = turnEntries.slice(first).flatMap((entry) => entry.model ?? []);
		const samplings = turnEntries
			.slice(first)
			.flatMap((entry, offset) => (entry.model ?? []).map(() => samplingAt[start + first + offset]));
		const output = after
			.filter((message) => message.role !== "system")
			.flatMap((message) => toItems(message, redact, "output"));
		const answers = after.filter((message) => message.role === "assistant") as AssistantLike[];
		const last = answers.at(-1);
		const definition = turnDefinition(sections.get(INSTRUCTIONS), after, samplings, options.definitions);
		const sampling = samplings[after.lastIndexOf(last as never)];
		const model = last?.model ?? "";
		const requests = answers.map((answer) => ({
			model: answer.model,
			...(answer.responseModel === undefined ? {} : { response_model: answer.responseModel }),
			...((answer.providerThinkingLevel ?? answer.thinkingLevel) === undefined
				? {}
				: { thinking_level: answer.providerThinkingLevel ?? answer.thinkingLevel }),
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
		const limit = turnEntries.find((entry) => entry.kind === LIMIT_ENTRY)?.data as LimitRecord | undefined;
		const next = entries[starts[turn + 1] ?? -1];
		const nextAt = (next?.model?.[0] as { timestamp?: number } | undefined)?.timestamp ?? Number.POSITIVE_INFINITY;
		const ids = (input.data as { ids?: unknown } | undefined)?.ids;
		const { reward, info } =
			options.feedback === undefined || options.feedback.length === 0
				? { reward: null, info: undefined }
				: rewardOf(
						signalsForTurn(options.feedback, {
							messageIds: Array.isArray(ids) ? ids.map(String) : [],
							entryIds: new Set(turnEntries.map((entry) => Number(entry.id))),
							from: startedAt,
							to: nextAt,
						}),
					);
		rollouts.push({
			schema: ROLLOUT_SCHEMA,
			responses_create_params: {
				input: inputItems,
				tools,
				model,
				parallel_tool_calls: true,
				...(sampling?.temperature === undefined ? {} : { temperature: sampling.temperature }),
				...(sampling?.maxTokens === undefined ? {} : { max_output_tokens: sampling.maxTokens }),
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
			reward,
			agent_ref: { type: "responses_api_agents", name: options.agent },
			gbot: {
				agent: options.agent,
				conversation_id: String(conversation.id),
				turn_index: turn,
				input_entry_id: Number(input.id),
				trigger: routine === undefined ? "message" : "routine",
				channels: channelsOf(input),
				...(Array.isArray(ids) && ids.length > 0 ? { message_ids: ids.map(String) } : {}),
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
				...(definition === undefined ? {} : { definition }),
				...(sampling === undefined ? {} : { sampling }),
				...(limit === undefined ? {} : { limit: { reason: limit.reason, limit: limit.limit } }),
				...(info === undefined ? {} : { reward: info }),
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
	provider?: string;
	responseModel?: string;
	thinkingLevel?: string;
	providerThinkingLevel?: string;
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

const INSTRUCTIONS = "instructions";

/**
 * The definition a turn's requests ran on: each request's provider and model, the instructions section in the
 * prompt when it was made, which a system message in the middle of the turn can change, and the sampling settings the
 * transcript says held then (`samplings`, one for each of `messages`).
 */
function turnDefinition(
	instructions: string | undefined,
	messages: readonly Message[],
	samplings: readonly (StoredSampling | undefined)[],
	known: RolloutOptions["definitions"],
): TurnDefinition | undefined {
	let section = instructions;
	const revisions: string[] = [];
	for (const [index, message] of messages.entries()) {
		if (message.role === "system") {
			const changed = message.sections?.[INSTRUCTIONS];
			if (changed === null) section = undefined;
			else if (changed !== undefined) section = changed;
			continue;
		}
		if (message.role !== "assistant") continue;
		const answer = message as unknown as AssistantLike;
		if (answer.provider === undefined) return undefined;
		revisions.push(
			definitionRevision({ provider: answer.provider, modelId: answer.model }, untagged(section), samplings[index]),
		);
	}
	const revision = revisions.at(-1);
	if (revision === undefined) return undefined;
	const label = known?.findLast((each) => each.revision === revision)?.label;
	return {
		revision,
		...(label === undefined ? {} : { label }),
		...(revisions.some((each) => each !== revision) ? { mixed: true as const } : {}),
	};
}

/** A section's text without the `<instructions>` tags pi-durable renders it in. */
function untagged(section: string | undefined): string | undefined {
	return section === undefined
		? undefined
		: (/^<instructions>\n([\s\S]*)\n<\/instructions>$/.exec(section)?.[1] ?? section);
}

/** The system prompt and tools in effect after the system messages so far, as pi-ai replays them. */
function replaySystem(messages: readonly Message[]): {
	instructions: string;
	sections: ReadonlyMap<string, string>;
	tools: Item[];
} {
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
	return { instructions: [...content, ...sections.values()].join("\n\n"), sections, tools: [...tools.values()] };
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

/** One line of an SFT export: a turn as chat messages, with the tools the agent had. */
export interface SftExample {
	readonly messages: Record<string, unknown>[];
	readonly tools: Record<string, unknown>[];
	readonly metadata: {
		readonly agent: string;
		readonly conversation_id: string;
		/**
		 * The conversation the turn belongs to, for splitting train and dev data by conversation: an eval sample
		 * (`<suite>:<case>:<sample>`), else the agent's conversation (`<agent>:<user>:<conversation>`).
		 */
		readonly session_id: string;
		readonly turn_index: number;
		/** `null` for an unrated turn kept by `unrated: "clean"`. */
		readonly reward: number | null;
		/** `eval`, `feedback`, `implicit`, `judge`, or `clean` (unrated, kept for its clean signals). */
		readonly reward_source: string;
		/** An estimate of the example's length in tokens (`approxTokens()`). */
		readonly tokens: number;
		/** The models that wrote the turn. */
		readonly models: readonly string[];
	};
}

/** A turn as chat-format messages: what the model was given (`prompt`) and what it did (`completion`). */
export function chatMessages(rollout: Rollout): {
	prompt: Record<string, unknown>[];
	completion: Record<string, unknown>[];
} {
	const convert = (items: readonly Record<string, unknown>[]) => {
		const messages: Record<string, unknown>[] = [];
		let assistant: { role: "assistant"; content: string; tool_calls?: Record<string, unknown>[] } | undefined;
		const flush = () => {
			if (assistant !== undefined) messages.push(assistant);
			assistant = undefined;
		};
		for (const item of items) {
			if (item.type === "message") {
				const text = (item.content as { text?: string }[]).map((part) => part.text ?? "").join("");
				if (item.role === "assistant") {
					assistant ??= { role: "assistant", content: "" };
					assistant.content = assistant.content === "" ? text : `${assistant.content}\n\n${text}`;
				} else {
					flush();
					messages.push({ role: item.role === "developer" ? "system" : String(item.role), content: text });
				}
			} else if (item.type === "function_call") {
				assistant ??= { role: "assistant", content: "" };
				assistant.tool_calls = [
					...(assistant.tool_calls ?? []),
					{ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } },
				];
			} else if (item.type === "function_call_output") {
				flush();
				messages.push({ role: "tool", tool_call_id: item.call_id, content: String(item.output ?? "") });
			}
		}
		flush();
		return messages;
	};
	const items = (list: readonly unknown[]) => list as readonly Record<string, unknown>[];
	return {
		prompt: convert(items(rollout.responses_create_params.input)),
		completion: convert(items(rollout.response.output)),
	};
}

function chatTools(rollout: Rollout): Record<string, unknown>[] {
	return rollout.responses_create_params.tools.map((tool) => ({
		type: "function",
		function: { name: tool.name, description: tool.description, parameters: tool.parameters },
	}));
}

/** The models whose requests wrote a turn. */
export function rolloutModels(rollout: Rollout): string[] {
	const models = rollout.gbot.requests.map((request) => request.model);
	return [...new Set(models.length > 0 ? models : [rollout.responses_create_params.model])];
}

/** Whether a Claude model wrote any of the turn. */
export function writtenByClaude(rollout: Rollout): boolean {
	return rolloutModels(rollout).some((model) => /claude/i.test(model));
}

/** A model ID, or a pattern with `*` (such as `claude-*`), as a regular expression. */
function modelPattern(text: string): RegExp {
	const escaped = text.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`^${escaped.join(".*")}$`);
}

/**
 * The turns that may go into a training export: by default every turn no Claude model wrote, since Anthropic's terms
 * limit using Claude's outputs to train other models. `includeModels` lets turns by those models in anyway, at your
 * own judgment of the terms: model IDs, or patterns such as `claude-*`. Other providers' terms can have similar
 * limits; their turns are kept, so check those terms too.
 */
export function trainingRollouts(
	rollouts: readonly Rollout[],
	options: { readonly includeModels?: readonly string[] } = {},
): { kept: Rollout[]; leftOut: number } {
	const included = (options.includeModels ?? []).map(modelPattern);
	const kept = rollouts.filter(
		(rollout) =>
			!rolloutModels(rollout).some(
				(model) => /claude/i.test(model) && !included.some((pattern) => pattern.test(model)),
			),
	);
	return { kept, leftOut: rollouts.length - kept.length };
}

export interface SftOptions {
	/** The lowest reward a rated turn may have. Default 0.8. */
	readonly minReward?: number;
	/**
	 * Turns no one rated: `skip` them (the default), or keep the `clean` ones: the turn finished with a final answer,
	 * no request failed, and no tool call returned an error. A correction from the owner rates a turn 0, so a
	 * corrected turn is never clean.
	 */
	readonly unrated?: "skip" | "clean";
	/** Leave out examples longer than this many tokens (by `approxTokens()`). */
	readonly maxTokens?: number;
	/** Keep one copy of examples with the same messages. Default true. */
	readonly dedupe?: boolean;
}

/** Whether a turn ended well by its own signals: a final answer, no failed request, no tool error. */
export function cleanTurn(rollout: Rollout): boolean {
	const signals = rollout.gbot.signals;
	return rollout.response.status === "completed" && !signals.unanswered && !signals.error && signals.tool_errors === 0;
}

/**
 * An estimate of a training example's length in tokens: its messages and tools as JSON, at four characters a token.
 * The trainer's own tokenizer gives the exact count.
 */
export function approxTokens(example: { readonly messages: unknown; readonly tools: unknown }): number {
	return Math.ceil(JSON.stringify([example.messages, example.tools]).length / 4);
}

/**
 * The turns whose reward is at least `minReward`, as supervised fine-tuning examples in the chat format (`messages`
 * with `system`, `user`, `assistant` with `tool_calls`, and `tool` roles, plus `tools`): rejection sampling, the
 * usual first step before RL. Unrated turns are left out unless `unrated` is `clean`. Pass the rollouts through
 * `trainingRollouts()` first, as `gbot export --sft` does.
 */
export function sftExamples(rollouts: readonly Rollout[], options: number | SftOptions = {}): SftExample[] {
	const settings: SftOptions = typeof options === "number" ? { minReward: options } : options;
	const minReward = settings.minReward ?? 0.8;
	const seen = new Set<string>();
	const examples: SftExample[] = [];
	for (const rollout of rollouts) {
		const rated = rollout.reward !== null;
		if (rated ? (rollout.reward as number) < minReward : settings.unrated !== "clean" || !cleanTurn(rollout))
			continue;
		const { prompt, completion } = chatMessages(rollout);
		const messages = [...prompt, ...completion];
		const tools = chatTools(rollout);
		const tokens = approxTokens({ messages, tools });
		if (settings.maxTokens !== undefined && tokens > settings.maxTokens) continue;
		if (settings.dedupe !== false) {
			const key = JSON.stringify(messages);
			if (seen.has(key)) continue;
			seen.add(key);
		}
		examples.push({
			messages,
			tools,
			metadata: {
				agent: rollout.gbot.agent,
				conversation_id: rollout.gbot.conversation_id,
				session_id: sessionId(rollout),
				turn_index: rollout.gbot.turn_index,
				reward: rollout.reward,
				reward_source: rated ? (rollout.gbot.reward?.source ?? "eval") : "clean",
				tokens,
				models: rolloutModels(rollout),
			},
		});
	}
	return examples;
}

/** The conversation a turn belongs to: its eval sample, else the agent's conversation with this user. */
function sessionId(rollout: Rollout): string {
	const run = rollout.gbot.eval;
	if (run !== undefined) return `${run.suite}:${run.case}:${run.sample}`;
	return `${rollout.gbot.agent}:${rollout.gbot.user ?? ""}:${rollout.gbot.conversation_id}`;
}

/** Counts that describe a training export: examples by model and by reward source, and their lengths in tokens. */
export interface TrainingStats {
	readonly examples: number;
	readonly models: Record<string, number>;
	readonly sources: Record<string, number>;
	readonly tokens: { readonly median: number; readonly max: number; readonly total: number };
}

export function trainingStats(examples: readonly SftExample[]): TrainingStats {
	const models: Record<string, number> = {};
	const sources: Record<string, number> = {};
	for (const example of examples) {
		for (const model of example.metadata.models) models[model] = (models[model] ?? 0) + 1;
		sources[example.metadata.reward_source] = (sources[example.metadata.reward_source] ?? 0) + 1;
	}
	const lengths = examples.map((example) => example.metadata.tokens).sort((a, b) => a - b);
	return {
		examples: examples.length,
		models,
		sources,
		tokens: {
			median: lengths[Math.floor((lengths.length - 1) / 2)] ?? 0,
			max: lengths.at(-1) ?? 0,
			total: lengths.reduce((sum, n) => sum + n, 0),
		},
	};
}

/** One line of a DPO export, in the conversational preference format TRL reads. */
export interface PreferencePair {
	readonly prompt: Record<string, unknown>[];
	readonly chosen: Record<string, unknown>[];
	readonly rejected: Record<string, unknown>[];
	readonly tools: Record<string, unknown>[];
	readonly metadata: {
		readonly agent: string;
		readonly chosen_reward: number;
		readonly rejected_reward: number;
		readonly models: readonly string[];
	};
}

export interface PreferenceOptions {
	/** The better answer's reward must be at least this. Default 0.8. */
	readonly minChosen?: number;
	/** The worse answer's reward must be at most this. Default 0.5. */
	readonly maxRejected?: number;
}

/**
 * Preference pairs for DPO: turns that answer the same request (the same agent and the same user messages, such as
 * the k samples of an eval case, or an owner asking the same thing twice) with a well-rated and a badly rated answer.
 * Each group gives one pair, its best turn against its worst.
 */
export function preferencePairs(rollouts: readonly Rollout[], options: PreferenceOptions = {}): PreferencePair[] {
	const minChosen = options.minChosen ?? 0.8;
	const maxRejected = options.maxRejected ?? 0.5;
	const pairs: PreferencePair[] = [];
	for (const group of sameRequestGroups(rollouts)) {
		const sorted = [...group].sort((a, b) => b.reward - a.reward);
		const best = sorted[0];
		const worst = sorted.at(-1);
		if (best === undefined || worst === undefined || best.reward < minChosen || worst.reward > maxRejected) continue;
		const chosen = chatMessages(best.rollout);
		pairs.push({
			prompt: chosen.prompt,
			chosen: chosen.completion,
			rejected: chatMessages(worst.rollout).completion,
			tools: chatTools(best.rollout),
			metadata: {
				agent: best.rollout.gbot.agent,
				chosen_reward: best.reward,
				rejected_reward: worst.reward,
				models: [...new Set([...rolloutModels(best.rollout), ...rolloutModels(worst.rollout)])],
			},
		});
	}
	return pairs;
}

/** The rated turns that answer the same request: the same agent and the same user messages. */
function sameRequestGroups(rollouts: readonly Rollout[]): { rollout: Rollout; reward: number }[][] {
	const groups = new Map<string, { rollout: Rollout; reward: number }[]>();
	for (const rollout of rollouts) {
		if (rollout.reward === null) continue;
		const users = chatMessages(rollout).prompt.filter((message) => message.role === "user");
		const key = JSON.stringify([rollout.gbot.agent, users.map((message) => message.content)]);
		groups.set(key, [...(groups.get(key) ?? []), { rollout, reward: rollout.reward }]);
	}
	return [...groups.values()];
}

/** A group of turns that answer the same request, with each turn's advantage over the group. */
export interface RewardGroup {
	readonly agent: string;
	/** The request's user messages. */
	readonly request: readonly string[];
	readonly rewards: readonly number[];
	readonly mean: number;
	readonly std: number;
	/**
	 * Each turn's reward less the group's mean, over the group's standard deviation (GRPO's group-relative
	 * advantage); all 0 when every turn scored the same, since such a group teaches a policy gradient nothing.
	 */
	readonly advantages: readonly number[];
	readonly rollouts: readonly Rollout[];
}

/**
 * The rated turns grouped by request (such as the k samples of an eval case), with GRPO's group-relative advantage
 * for each turn. Groups where every turn scored the same have no signal for RL; `passRate` in `rlvrTasks()` and the
 * spread here say which requests are worth training on.
 */
export function rewardGroups(rollouts: readonly Rollout[]): RewardGroup[] {
	return sameRequestGroups(rollouts).map((group) => {
		const rewards = group.map((member) => member.reward);
		const mean = rewards.reduce((sum, r) => sum + r, 0) / rewards.length;
		const std = Math.sqrt(rewards.reduce((sum, r) => sum + (r - mean) ** 2, 0) / rewards.length);
		const first = group[0]?.rollout as Rollout;
		return {
			agent: first.gbot.agent,
			request: chatMessages(first)
				.prompt.filter((message) => message.role === "user")
				.map((message) => String(message.content)),
			rewards,
			mean,
			std,
			advantages: rewards.map((r) => (std === 0 ? 0 : (r - mean) / std)),
			rollouts: group.map((member) => member.rollout),
		};
	});
}

/**
 * One line of an RLVR export: a step of a verified turn, as a prompt the policy completes and a reference its
 * completion is checked against. `training/python/rlvr.py` scores a completion: the same tool with the same
 * arguments, or a text answer where the reference answered in text.
 */
export interface RlvrTask {
	/** The conversation up to the step: what the policy is given. */
	readonly messages: Record<string, unknown>[];
	readonly tools: Record<string, unknown>[];
	/** What the verified turn did at this step: its tool calls (arguments parsed), or its text answer. */
	readonly reference:
		| { readonly tool_calls: { readonly name: string; readonly arguments: Record<string, unknown> }[] }
		| { readonly content: string };
	readonly metadata: {
		readonly agent: string;
		readonly session_id: string;
		/** The step's place in the turn, from 0. */
		readonly step: number;
		readonly reward: number;
		/** The share of the group's turns with reward at least `minReward`. */
		readonly pass_rate: number;
		readonly group_size: number;
		readonly models: readonly string[];
	};
}

export interface RlvrOptions {
	/** A verified turn's reward must be at least this. Default 1: only turns that passed every check. */
	readonly minReward?: number;
	/**
	 * Leave out groups whose pass rate is above this. Default 1 (keep all): a request every sample solved still
	 * anchors the policy, but lowering this (such as 0.75) spends the RL steps on requests the model sometimes fails.
	 */
	readonly maxPassRate?: number;
}

function parsedArguments(text: unknown): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(String(text ?? "{}"));
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/**
 * Tasks for reinforcement learning with verifiable rewards (RLVR, such as GRPO): for each request with a verified
 * turn (reward at least `minReward`), one task per step of that turn, from the conversation up to the step and what
 * the turn did there. The trainer samples several completions of each task and rewards those that match the
 * reference, so the reward is checked by a program, not judged. Pass the rollouts through `trainingRollouts()` first,
 * as `gbot export --rlvr` does.
 */
export function rlvrTasks(rollouts: readonly Rollout[], options: RlvrOptions = {}): RlvrTask[] {
	const minReward = options.minReward ?? 1;
	const maxPassRate = options.maxPassRate ?? 1;
	const tasks: RlvrTask[] = [];
	for (const group of sameRequestGroups(rollouts)) {
		const sorted = [...group].sort((a, b) => b.reward - a.reward);
		const best = sorted[0];
		if (best === undefined || best.reward < minReward) continue;
		const passRate = group.filter((member) => member.reward >= minReward).length / group.length;
		if (passRate > maxPassRate) continue;
		const { prompt, completion } = chatMessages(best.rollout);
		const tools = chatTools(best.rollout);
		let step = 0;
		completion.forEach((message, index) => {
			if (message.role !== "assistant") return;
			const calls = (message.tool_calls ?? []) as { function: { name: string; arguments: unknown } }[];
			const reference =
				calls.length > 0
					? {
							tool_calls: calls.map((call) => ({
								name: call.function.name,
								arguments: parsedArguments(call.function.arguments),
							})),
						}
					: { content: String(message.content ?? "") };
			tasks.push({
				messages: [...prompt, ...completion.slice(0, index)],
				tools,
				reference,
				metadata: {
					agent: best.rollout.gbot.agent,
					session_id: sessionId(best.rollout),
					step: step++,
					reward: best.reward,
					pass_rate: passRate,
					group_size: group.length,
					models: rolloutModels(best.rollout),
				},
			});
		});
	}
	return tasks;
}
