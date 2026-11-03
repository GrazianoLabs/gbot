import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	AssistantEntry,
	type Conversation,
	type ConversationId,
	createRegistry,
	type EntryId,
	type Extension,
	Harness,
	type HarnessOptions,
	type SettledTask,
	type Storage,
	type SubmissionId,
	type Task,
	type TaskId,
} from "@earendil-works/pi-durable";
import { withClientToolsets } from "@gbot/computer";
import { type AgentDefinition, agentChoices, agentExtensions, defineAgent } from "@gbot/sdk";

export interface AgentHostOptions {
	readonly agent: AgentDefinition;
	/** The agent's own storage. One process owns a storage, so gbot gives each agent its own. */
	readonly storage: Storage;
	/**
	 * The model catalog and credentials. gbot sends `ComputerUse` and `browserUse()` tools to Claude as its client
	 * toolsets, through `withClientToolsets()`, which changes no other request.
	 */
	readonly models: Models;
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
	readonly agent: AgentDefinition;
	readonly harness: Harness;
	readonly root: Conversation;
	/** The conversations people talk to the agent in: the root, and each user's own. */
	private readonly mains = new Map<ConversationId, Conversation>();

	private constructor(agent: AgentDefinition, harness: Harness, root: Conversation) {
		this.agent = agent;
		this.harness = harness;
		this.root = root;
		this.mains.set(root.id, root);
	}

	/** Count a conversation as one of the agent's own, such as a user's: not a helper's. */
	addMain(conversation: Conversation): void {
		this.mains.set(conversation.id, conversation);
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
		const agent =
			options.extensions === undefined || options.extensions.length === 0
				? options.agent
				: defineAgent({
						...options.agent,
						extensions: [...(options.agent.extensions ?? []), ...options.extensions],
					});
		const registry = createRegistry();
		for (const extension of agentExtensions(agent)) registry.install(extension);
		const harness = await Harness.open(
			options.storage,
			{
				models: withClientToolsets(options.models),
				registry,
				env: options.env,
				onReport: options.onReport,
				now: options.now,
				setTimer: options.setTimer,
				...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
				...(options.settings === undefined ? {} : { settings: options.settings }),
			},
			context,
		);
		const root = await harness.root(context, { agent: agentChoices(agent) });
		// Keep the stored choices in step with the definition this process loaded.
		await root.configure(agentChoices(agent), context);
		harness.resume();
		return new AgentHost(agent, harness, root);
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
			return { status: "unanswered", reason, ...(detail === undefined ? {} : { detail }) };
		}
		const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		return { status: "done", text: assistantText(answer?.model), answerId: settled.answer };
	}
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
