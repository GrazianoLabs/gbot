import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	AssistantEntry,
	type Conversation,
	createRegistry,
	Harness,
	type HarnessOptions,
	type SettledTask,
	type Storage,
	type Task,
	type TaskId,
} from "@earendil-works/pi-durable";
import { type AgentDefinition, agentChoices, agentExtensions } from "@gbot/sdk";

export interface AgentHostOptions {
	readonly agent: AgentDefinition;
	/** The agent's own storage. One process owns a storage, so gbot gives each agent its own. */
	readonly storage: Storage;
	readonly models: Models;
	/** The agent's computer, for example `localComputer()` from `@gbot/computer`. */
	readonly env?: HarnessOptions["env"];
	readonly onReport?: HarnessOptions["onReport"];
}

export type AskResult =
	| { readonly status: "done"; readonly text: string }
	| { readonly status: "unanswered"; readonly reason: string };

/**
 * One agent on one pi-durable Harness. Opening it recovers whatever a previous process left unfinished, so a run cut
 * off by a crash continues here.
 */
export class AgentHost {
	readonly agent: AgentDefinition;
	readonly harness: Harness;
	readonly root: Conversation;

	private constructor(agent: AgentDefinition, harness: Harness, root: Conversation) {
		this.agent = agent;
		this.harness = harness;
		this.root = root;
	}

	static async open(options: AgentHostOptions, context: Context = BACKGROUND_CONTEXT): Promise<AgentHost> {
		const registry = createRegistry();
		for (const extension of agentExtensions(options.agent)) registry.install(extension);
		const harness = await Harness.open(
			options.storage,
			{ models: options.models, registry, env: options.env, onReport: options.onReport },
			context,
		);
		const root = await harness.root(context, { agent: agentChoices(options.agent) });
		// Keep the stored choices in step with the definition this process loaded.
		await root.configure(agentChoices(options.agent), context);
		harness.resume();
		return new AgentHost(options.agent, harness, root);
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

	/** Wait for a submission admitted earlier, for example by a process that crashed before it was answered. */
	async waitFor(requestId: string, context: Context = BACKGROUND_CONTEXT): Promise<AskResult> {
		// Submitting again with the same request ID returns the existing submission; the content is ignored.
		const submission = await this.root.submit({ type: "input", content: "", requestId }, context);
		return this.result(await submission.wait(context), context);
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
	): Promise<AskResult> {
		if (settled.status !== "done" || settled.type !== "input") {
			return { status: "unanswered", reason: "reason" in settled && settled.reason ? settled.reason : "unknown" };
		}
		const answer = await this.root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		return { status: "done", text: assistantText(answer?.model) };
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
