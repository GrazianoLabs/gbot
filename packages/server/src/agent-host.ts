// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	AssistantEntry,
	type Conversation,
	type ConversationId,
	configure,
	createRegistry,
	type EntryId,
	type Extension,
	Harness,
	type HarnessOptions,
	type HarnessSettings,
	type Registry,
	type SettledTask,
	type Storage,
	type SubmissionId,
	type Task,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { withClientToolsets } from "@gbot/computer";
import { type AgentDefinition, agentChoices, agentExtensions, defineAgent, redefineAgent } from "@gbot/sdk";
import { Audit, type AuditActor } from "./audit.ts";
import {
	checkSampling,
	cleanSampling,
	type Definition,
	type DefinitionChange,
	DefinitionDoc,
	type DefinitionSpan,
	type DefinitionStore,
	definitionAt,
	definitionRevision,
	HISTORY_KEPT,
	mergeOverride,
	SAMPLING_ENTRY,
	SamplingDoc,
	samplingKey,
	samplingOptions,
	type TurnDefinition,
	validateDefinitionChange,
	validateSampling,
} from "./definition.ts";
import { generationRouting } from "./generation-routing.ts";
import { limitDetail, limitFor } from "./limits.ts";
import type { ModelPolicy } from "./model-policy.ts";
import { checkModels } from "./providers.ts";

export interface AgentHostOptions {
	readonly agent: AgentDefinition;
	/** The agent's own storage. One process owns a storage, so gbot gives each agent its own. */
	readonly storage: Storage;
	/**
	 * The model catalog and credentials. gbot sends `ComputerUse` and `browserUse()` tools to Claude as its client
	 * toolsets, through `withClientToolsets()`, which changes no other request.
	 */
	readonly models: Models;
	readonly modelPolicy?: ModelPolicy;
	readonly overBudget?: () => boolean;
	/** The agent's computer, for example `localComputer()` from `@gbot/computer`. */
	readonly env?: HarnessOptions["env"];
	readonly onReport?: HarnessOptions["onReport"];
	/** The Harness clock, for tests on a fake clock: pass both, as pi-durable's `HarnessOptions` explains. */
	readonly now?: HarnessOptions["now"];
	readonly setTimer?: HarnessOptions["setTimer"];
	/**
	 * Where pi-durable records its spans and metrics, and pi-ai its model requests (tokens, cost); a `TelemetryContext`
	 * such as `GbotTelemetry.forAgent(name)`. Default: none.
	 */
	readonly telemetry?: HarnessOptions["telemetry"];
	/** pi-durable's run policy, such as `compaction` thresholds. */
	readonly settings?: HarnessOptions["settings"];
	/** Extra extensions to install and select next to the agent's own, such as the server's `send_to_user`. */
	readonly extensions?: readonly Extension[];
}

export type AskResult =
	| {
			readonly status: "done";
			readonly text: string;
			/** The answer's entry. Inputs answered by one run, such as a steer and the input it joined, share it. */
			readonly answerId?: EntryId;
			/** The definition the turn ran on: see `AgentHost.definition`. */
			readonly definition?: TurnDefinition;
	  }
	| {
			readonly status: "unanswered";
			readonly reason: string;
			/** What went wrong, when pi-durable says, such as the provider's error for `model_error`. */
			readonly detail?: string;
	  };

/** An input that was admitted but not yet answered, for example because the process that admitted it was killed. */
export interface PendingInput {
	readonly submissionId: SubmissionId;
	readonly requestId?: string;
}

/**
 * One agent on one pi-durable Harness. Opening it recovers whatever a previous process left unfinished, so a run cut
 * off by a crash continues here.
 */
export class AgentHost {
	readonly harness: Harness;
	readonly root: Conversation;
	/** The agent's audit trail: who changed its definition, its users and their conversations, and when. */
	readonly audit: Audit;
	/** The conversations people talk to the agent in: the root, and each user's own. */
	private readonly mains = new Map<ConversationId, Conversation>();
	/** The agent as the config defines it, and as it runs now: `redefine()` changes the second. */
	private readonly configured: AgentDefinition;
	private current: AgentDefinition;
	private override: DefinitionStore["override"];
	private readonly history: DefinitionSpan[];
	private readonly models: AgentHostOptions["models"];
	/** What the harness reads the sampling settings of each request from. */
	private readonly live: { agent: AgentDefinition };
	/** The agent has had sampling settings at some time, so its conversations' transcripts say which. */
	private sampled: boolean;
	/** One `redefine()` at a time. */
	private redefining: Promise<unknown> = Promise.resolve();
	/** When this process opened the agent. */
	private readonly opened = Date.now();
	private readonly registry: Registry;

	private constructor(
		harness: Harness,
		root: Conversation,
		audit: Audit,
		registry: Registry,
		definition: {
			readonly configured: AgentDefinition;
			readonly current: AgentDefinition;
			readonly override: DefinitionStore["override"];
			readonly history: DefinitionSpan[];
			readonly models: AgentHostOptions["models"];
			readonly live: { agent: AgentDefinition };
			readonly sampled: boolean;
		},
	) {
		this.harness = harness;
		this.root = root;
		this.audit = audit;
		this.registry = registry;
		this.configured = definition.configured;
		this.current = definition.current;
		this.override = definition.override;
		this.history = definition.history;
		this.models = definition.models;
		this.live = definition.live;
		this.sampled = definition.sampled;
		this.mains.set(root.id, root);
	}

	/**
	 * Replace one of the agent's extensions while it runs, by its name, such as `gbot.mcp` after an MCP server was
	 * reloaded: the next request offers its tools, and a tool call resolves its name against them.
	 */
	install(extension: Extension): void {
		if (this.registry.snapshot().extension(extension.name) === undefined) {
			throw new Error(`the agent has no extension ${extension.name} to replace`);
		}
		this.registry.install(extension);
	}

	/** The agent's extensions as they run now, in order. */
	get extensions(): readonly Extension[] {
		return this.registry.snapshot().installed();
	}

	/** The agent as it runs now: the config's definition, with the model and instructions `redefine()` last gave it. */
	get agent(): AgentDefinition {
		return this.current;
	}

	/** What the agent runs on now: its model, instructions and sampling settings, their revision, and since when. */
	get definition(): Definition {
		const span = this.history.at(-1) as DefinitionSpan;
		return {
			revision: span.revision,
			...(span.label === undefined ? {} : { label: span.label }),
			model: this.current.model,
			...(this.current.instructions === undefined ? {} : { instructions: this.current.instructions }),
			...(this.current.sampling === undefined ? {} : { sampling: this.current.sampling }),
			since: new Date(span.at === 0 ? this.opened : span.at).toISOString(),
			source: this.override === undefined ? "config" : "api",
		};
	}

	/** The definitions the agent has run on, oldest first, each with the time it took effect. */
	get definitions(): readonly DefinitionSpan[] {
		return this.history.map((span) => ({ ...span }));
	}

	/**
	 * Change the model, the instructions, the sampling settings or the label of the running agent, in every conversation
	 * people talk to it in, in one commit. A request already prepared keeps what it was prepared with; the next one uses the new definition.
	 * The change is stored: it holds across restarts until the config's own definition of the agent changes, which
	 * takes over again. `null` goes back to the config's definition now. Throws when the model does not exist, its
	 * provider has no key, or it would not get a sampling setting, and changes nothing then. A change is recorded in the audit trail in the same commit.
	 */
	redefine(
		change: DefinitionChange | null,
		/** Who changes it, for the audit trail. Default `program`. */
		by: AuditActor = { actor: "program" },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<Definition> {
		const next = this.redefining.then(
			() => this.applyDefinition(change, by, context),
			() => this.applyDefinition(change, by, context),
		);
		this.redefining = next.catch(() => undefined);
		return next;
	}

	private async applyDefinition(
		change: DefinitionChange | null,
		by: AuditActor,
		context: Context,
	): Promise<Definition> {
		if (change !== null) validateDefinitionChange(change);
		const override = change === null ? undefined : mergeOverride(this.override, change);
		const agent = override === undefined ? this.configured : redefineAgent(this.configured, override);
		await checkModels(this.models, [{ where: `agent ${agent.name}`, ref: agent.model }]);
		checkSampling(this.models, agent.model, agent.sampling, `agent ${agent.name}`);
		const revision = definitionRevision(agent.model, agent.instructions, agent.sampling);
		const last = this.history.at(-1);
		const changed = last?.revision !== revision || last.label !== override?.label;
		const span: DefinitionSpan = {
			revision,
			...(override?.label === undefined ? {} : { label: override.label }),
			at: Date.now(),
		};
		const base = definitionRevision(this.configured.model, this.configured.instructions, this.configured.sampling);
		const sampled = this.sampled || agent.sampling !== undefined;
		await this.root.commit(async (tx) => {
			for (const id of this.mains.keys()) {
				await configure(tx, id, {
					model: agent.model,
					instructions: agent.instructions ?? null,
					thinkingLevel: agent.sampling?.thinkingLevel ?? null,
				});
				if (sampled) await markSampling(tx, id, agent);
			}
			const doc = await tx.doc(DefinitionDoc);
			if (sampled) doc.sampled = true;
			if (override === undefined) {
				delete doc.override;
				delete doc.base;
			} else {
				doc.override = override;
				doc.base = base;
			}
			if (!changed) return;
			doc.history = [...this.history, span].slice(-HISTORY_KEPT);
			await this.audit.record(tx, {
				type: "definition.changed",
				...by,
				data: definitionChanged(last, span, agent, override === undefined ? "config" : "api", this.mains.size),
			});
		}, context);
		this.current = agent;
		this.live.agent = agent;
		this.sampled = sampled;
		this.override = override;
		if (changed) {
			this.history.push(span);
			this.history.splice(0, Math.max(0, this.history.length - HISTORY_KEPT));
		}
		return this.definition;
	}

	/**
	 * The definition a turn ran on, from when it was answered and, to see a change in the middle of it, when its input
	 * arrived (both epoch milliseconds). `undefined` for a turn older than the agent's record of its definitions.
	 */
	definitionFor(answeredAt: number, startedAt?: number): TurnDefinition | undefined {
		return definitionAt(this.history, answeredAt, startedAt);
	}

	/** Count a conversation as one of the agent's own, such as a user's: not a helper's. */
	addMain(conversation: Conversation): void {
		this.mains.set(conversation.id, conversation);
	}

	/**
	 * Make a conversation's transcript say which sampling settings its requests are sent with from here on, when it
	 * does not already: for a conversation that joins after the settings were set. Nothing is read or written for an
	 * agent that never had sampling settings.
	 */
	async trackSampling(conversation: Conversation, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		if (!this.sampled) return;
		const mark = await this.harness.snapshot(SamplingDoc, conversation.id, context);
		if ((mark?.current ?? "") === samplingKey(this.current.sampling)) return;
		await conversation.commit((tx) => markSampling(tx, conversation.id, this.current), context);
	}

	/** Stop counting a conversation as one of the agent's own, such as one that was erased. */
	removeMain(id: ConversationId): void {
		if (id !== this.root.id) this.mains.delete(id);
	}

	/** Whether people talk to the agent in this conversation: the root or a user's, not a helper's. */
	isMain(id: unknown): boolean {
		return this.mains.has(id as ConversationId);
	}

	/** The root and each user's conversation, the root first. */
	get mainConversations(): readonly Conversation[] {
		return [...this.mains.values()];
	}

	/** One of the agent's own conversations by ID, or `undefined` for a helper's or an unknown one. */
	main(id: unknown): Conversation | undefined {
		return this.mains.get(id as ConversationId);
	}

	static async open(options: AgentHostOptions, context: Context = BACKGROUND_CONTEXT): Promise<AgentHost> {
		const models = withClientToolsets(options.models);
		const routing = options.modelPolicy && generationRouting(models, options.modelPolicy, options.overBudget);
		const extensions = [...(options.extensions ?? []), ...(routing ? [routing.extension] : [])];
		const configured =
			extensions.length === 0
				? options.agent
				: defineAgent({
						...options.agent,
						extensions: [...(options.agent.extensions ?? []), ...extensions],
					});
		if (configured.sampling !== undefined) {
			validateSampling(configured.sampling, `agent ${configured.name}: sampling`);
			checkSampling(options.models, configured.model, configured.sampling, `agent ${configured.name}`);
		}
		const registry = createRegistry();
		for (const extension of agentExtensions(configured)) registry.install(extension);
		// The harness reads its settings at every request: the sampling settings are those of the agent as it runs then.
		const live = { agent: configured };
		const given = options.settings;
		const settings = (): HarnessSettings => {
			const base = (typeof given === "function" ? given() : given) ?? {};
			const sampling = samplingOptions(live.agent.sampling);
			// Allow one harness re-entry after a crash. The journal alone decides whether another dispatch is safe.
			if (routing)
				return {
					...base,
					retry: { enabled: true, maxRetries: 1, baseDelayMs: 100 },
					stream: { ...base.stream, ...sampling },
				};
			if (Object.keys(sampling).length === 0) return base;
			// pi-durable hands its `stream` settings to pi-ai as request options, whatever fields they have.
			return { ...base, stream: { ...base.stream, ...sampling } };
		};
		const harness = await Harness.open(
			options.storage,
			{
				models: routing?.models ?? models,
				registry,
				env: options.env,
				onReport: options.onReport,
				now: options.now,
				setTimer: options.setTimer,
				...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
				settings,
			},
			context,
		);
		const root = await harness.root(context, { agent: agentChoices(configured) });
		// A definition changed while running holds until the config's own definition changes.
		const stored = await harness.snapshot(DefinitionDoc, context);
		const base = definitionRevision(configured.model, configured.instructions, configured.sampling);
		const override = stored?.override !== undefined && stored.base === base ? stored.override : undefined;
		const agent = override === undefined ? configured : redefineAgent(configured, override);
		live.agent = agent;
		const sampled = stored?.sampled === true || agent.sampling !== undefined;
		const revision = definitionRevision(agent.model, agent.instructions, agent.sampling);
		const history = [...(stored?.history ?? [])];
		if (history.length === 0) {
			// No record yet: the storage has run on what its root conversation holds, since it was made. Nothing is
			// written for that; the record starts with the first change.
			const was = await root.agent(context);
			history.push({
				revision: was.model === undefined ? revision : definitionRevision(was.model, was.instructions),
				at: 0,
			});
		}
		// Keep the stored choices in step with the definition this process loaded.
		await root.configure(agentChoices(agent), context);
		const last = history.at(-1);
		const changed = last?.revision !== revision || last.label !== override?.label;
		if (changed) {
			history.push({
				revision,
				...(override?.label === undefined ? {} : { label: override.label }),
				at: Date.now(),
			});
		}
		const audit = new Audit(harness, root);
		if (changed || (stored?.override !== undefined && override === undefined)) {
			await root.commit(async (tx) => {
				const doc = await tx.doc(DefinitionDoc);
				doc.history = history.slice(-HISTORY_KEPT);
				if (sampled) {
					doc.sampled = true;
					await markSampling(tx, root.id, agent);
				}
				if (override === undefined) {
					delete doc.override;
					delete doc.base;
				}
				if (!changed) return;
				// The config file gave the agent another definition since the last start.
				await audit.record(tx, {
					type: "definition.changed",
					actor: "config",
					data: definitionChanged(last, history.at(-1) as DefinitionSpan, agent, "config", 1),
				});
			}, context);
		}
		harness.resume();
		return new AgentHost(harness, root, audit, registry, {
			configured,
			current: agent,
			override,
			history: history.slice(-HISTORY_KEPT),
			models: options.models,
			live,
			sampled,
		});
	}

	/**
	 * Send one input to the agent's root conversation and wait for the answer. A `requestId` makes a retry after a
	 * restart find the same submission instead of asking twice.
	 */
	async ask(text: string, options: { readonly requestId?: string } = {}, context: Context = BACKGROUND_CONTEXT) {
		const submission = await this.root.submit(
			{ type: "input", content: text, requestId: options.requestId },
			context,
		);
		const settled = await submission.wait(context);
		return this.result(settled, context);
	}

	/**
	 * Inputs to the root conversation that were admitted but not answered yet, oldest first. After a crash, these are the
	 * runs the new process is finishing; wait for each with `waitForSubmission()`.
	 */
	async pending(context: Context = BACKGROUND_CONTEXT): Promise<PendingInput[]> {
		const inspection = await this.harness.inspect(context);
		return inspection.submissions
			.filter((record) => record.type === "input" && record.conversationId === this.root.id)
			.map((record) => ({ submissionId: record.id, requestId: record.requestId }));
	}

	/** Wait for an input admitted earlier, including one admitted by a process that has since died. */
	async waitForSubmission(
		id: SubmissionId,
		context: Context = BACKGROUND_CONTEXT,
		/** The conversation it was submitted to. Default: the one the submission names. */
		conversation?: Conversation,
	): Promise<AskResult> {
		const submission = await this.harness.submission(id, context);
		if (submission === undefined) return { status: "unanswered", reason: "not_found" };
		const settled = await submission.wait(context);
		const target =
			conversation ??
			this.main(settled.conversationId) ??
			(await this.harness.conversation(settled.conversationId, context)) ??
			this.root;
		return this.result(settled, context, target);
	}

	/**
	 * Start a durable task in the agent's root conversation. The task must be listed in the agent's `tasks`. It is
	 * stored before this returns, so it runs to completion even if the process restarts.
	 */
	async startTask<I, S extends { phase: string }, R, H extends object>(
		task: Task<I, S, R, H>,
		input: I,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<TaskId<R>> {
		return this.root.commit((tx) => tx.createTask(task, input, { ownership: { kind: "conversation" } }), context);
	}

	/** Wait until a task is terminal, including one started by an earlier process. */
	async waitForTask<R>(id: TaskId<R>, context: Context = BACKGROUND_CONTEXT): Promise<SettledTask<R>> {
		return this.harness.waitForTask(id, context);
	}

	async close(context: Context = BACKGROUND_CONTEXT): Promise<void> {
		await this.harness.close(context);
	}

	private async result(
		settled: Awaited<ReturnType<Awaited<ReturnType<Conversation["submit"]>>["wait"]>>,
		context: Context,
		conversation: Conversation = this.root,
	): Promise<AskResult> {
		if (settled.status !== "done" || settled.type !== "input") {
			const reason = "reason" in settled && settled.reason ? settled.reason : "unknown";
			const detail = describe("detail" in settled ? settled.detail : undefined);
			// A turn limit ends a run by aborting it, and says so in the transcript.
			if (reason === "aborted" && settled.type === "input" && settled.entry !== undefined) {
				const limit = await limitFor(conversation, settled.entry, settled.id, context);
				if (limit !== undefined) return { status: "unanswered", reason: limit.reason, detail: limitDetail(limit) };
			}
			return { status: "unanswered", reason, ...(detail === undefined ? {} : { detail }) };
		}
		const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		const answeredAt = timestampOf(answer?.model);
		let startedAt: number | undefined;
		// Only an agent whose definition has changed can have changed it in the middle of this turn.
		if (answeredAt !== undefined && this.history.length > 1) {
			const input = await conversation.entries(
				{ minEntryId: settled.entry, maxEntryId: settled.entry },
				1,
				undefined,
				context,
			);
			startedAt = timestampOf(input.items[0]?.model);
		}
		const definition = answeredAt === undefined ? undefined : this.definitionFor(answeredAt, startedAt);
		return {
			status: "done",
			text: assistantText(answer?.model),
			answerId: settled.answer,
			...(definition === undefined ? {} : { definition }),
		};
	}
}

/** The data of a `definition.changed` audit event. */
function definitionChanged(
	from: DefinitionSpan | undefined,
	to: DefinitionSpan,
	agent: AgentDefinition,
	source: "config" | "api",
	conversations: number,
) {
	const sampling = cleanSampling(agent.sampling);
	return {
		from:
			from === undefined
				? null
				: { revision: from.revision, ...(from.label === undefined ? {} : { label: from.label }) },
		to: {
			revision: to.revision,
			...(to.label === undefined ? {} : { label: to.label }),
			model: `${agent.model.provider}/${agent.model.modelId}`,
			...(sampling === undefined ? {} : { sampling }),
		},
		source,
		conversations,
	};
}

/**
 * Write into a conversation's transcript which sampling settings its requests are sent with from here on, unless its
 * last such entry already says so.
 */
async function markSampling(tx: Tx, id: ConversationId, agent: AgentDefinition): Promise<void> {
	const key = samplingKey(agent.sampling);
	const mark = await tx.doc(SamplingDoc, id);
	if (mark.current === key) return;
	await tx.appendEntry(id, { kind: SAMPLING_ENTRY, data: { sampling: cleanSampling(agent.sampling) ?? null } });
	mark.current = key;
}

/** When an entry's first model message was made, in epoch milliseconds. */
function timestampOf(messages: unknown): number | undefined {
	const timestamp = Array.isArray(messages)
		? (messages[0] as { timestamp?: unknown } | undefined)?.timestamp
		: undefined;
	return typeof timestamp === "number" ? timestamp : undefined;
}

function assistantText(messages: unknown): string {
	if (!Array.isArray(messages)) return "";
	const parts: string[] = [];
	for (const message of messages) {
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") parts.push(content);
		else if (Array.isArray(content)) {
			for (const block of content) {
				if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
					parts.push(block.text);
				}
			}
		}
	}
	return parts.join("");
}

/** A submission's `detail` as one line: a string, an error's message, or its JSON. */
function describe(detail: unknown): string | undefined {
	if (detail === undefined || detail === null) return undefined;
	if (typeof detail === "string") return detail;
	const message =
		(detail as { message?: unknown; errorMessage?: unknown }).message ??
		(detail as { errorMessage?: unknown }).errorMessage;
	return typeof message === "string" ? message : JSON.stringify(detail).slice(0, 500);
}
