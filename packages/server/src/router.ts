import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	defineExtension,
	defineTool,
	type EntryId,
	type Extension,
	type SubmissionId,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { AgentHost, AskResult } from "./agent-host.ts";
import type { RouterSettings } from "./config.ts";

/** Something that arrived for the agent on a channel. */
export interface InboundMessage {
	/** The channel it came on, such as `http` or `ws`. */
	readonly channel: string;
	/**
	 * The channel's ID for the message. A message that arrives again with the same channel and ID, such as a client's
	 * retry, is the same message: it is not submitted twice. Default: a new random ID.
	 */
	readonly id?: string;
	readonly text: string;
	/**
	 * `owner`: the owner's message. It steers a running turn, and its answer is sent to the owner's clients.
	 * `background`: anything else, such as a routine. It queues behind the running work, and its answer is not sent;
	 * the agent reaches the user only by calling `send_to_user`. Default `owner`.
	 */
	readonly priority?: "owner" | "background";
	/** Who sent it, by the name in the config's `users`. Default: the first owner. */
	readonly user?: string;
}

/** What the router tells the owner's clients. */
export type RouterEvent =
	/** A message was taken in; it is not answered yet. */
	| { readonly type: "accepted"; readonly id: string; readonly user?: string }
	/**
	 * The answer to owner messages: a batch shares one. A steer joins the run already going, so its answer and the
	 * answer to the input it joined are the same entry, with the same `answerId`; show it once.
	 */
	| {
			readonly type: "answer";
			readonly ids: readonly string[];
			readonly status: "done" | "unanswered";
			/** The answer, or why there is none. */
			readonly text: string;
			readonly answerId?: EntryId;
			/** The user the answer is for. */
			readonly user?: string;
	  }
	/** The agent called `send_to_user`. */
	| { readonly type: "message"; readonly text: string; readonly user?: string };

/** A message the router took in, as `observe()` shows it. */
export interface ObservedMessage {
	readonly id: string;
	readonly text: string;
	readonly priority: "owner" | "background";
	readonly user?: string;
}

/** Where a message stands. */
export type MessageStatus =
	| { readonly id: string; readonly status: "waiting" | "submitted" }
	| { readonly id: string; readonly status: "done"; readonly text: string }
	| { readonly id: string; readonly status: "unanswered"; readonly reason: string; readonly detail?: string };

/** Delivers the agent's `send_to_user` messages. Make one, pass `outbox.extension` to the agent, then subscribe. */
export class Outbox {
	readonly extension: Extension;
	private readonly listeners = new Set<(text: string, conversationId: ConversationId) => void>();

	constructor() {
		this.extension = defineExtension({
			name: "gbot.user",
			tools: [
				defineTool({
					name: "send_to_user",
					description:
						"Send the user a message now. Use it to tell them about background work, such as the result of a " +
						"routine. Your final answer to a message from the user reaches them without this tool.",
					parameters: Type.Object({ text: Type.String({ description: "The message, in Markdown." }) }),
					// Not replay-safe: after a crash mid-call the agent is told, instead of the user getting it twice.
					execute: async ({ text }, api) => {
						if (this.listeners.size === 0) {
							return {
								output: [
									{ type: "text", text: "No client is connected; the message is kept in the transcript." },
								],
							};
						}
						for (const listener of this.listeners) listener(text, api.conversationId);
						return { output: [{ type: "text", text: "Sent." }] };
					},
				}),
			],
		});
	}

	/** Hear each `send_to_user` message, with the conversation that sent it. */
	subscribe(listener: (text: string, conversationId: ConversationId) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}

interface Pending {
	readonly ids: string[];
	readonly texts: string[];
	timer?: NodeJS.Timeout;
	readonly firstAt: number;
}

interface Record {
	status: MessageStatus;
	submissionId?: SubmissionId;
	readonly settled: Promise<MessageStatus>;
	settle(status: MessageStatus): void;
	/** Resolves once pi-durable has stored the message's input, or it failed. */
	readonly stored: Promise<MessageStatus>;
	store(status: MessageStatus): void;
}

const RECORDS_KEPT = 1000;

/** What channels need of a router: `Router` for one conversation, `UserRouters` for an agent's users. */
export interface MessageRouter {
	accept(message: InboundMessage): string;
	status(id: string): MessageStatus | undefined;
	stored(id: string): Promise<MessageStatus | undefined>;
	submission(id: string): SubmissionId | undefined;
	wait(id: string): Promise<MessageStatus | undefined>;
	subscribe(listener: (event: RouterEvent) => void): () => void;
	observe(observer: (message: ObservedMessage) => void): () => void;
	close(): Promise<void>;
	/** Who sent a message, by user name, for a router of several users. */
	userOf?(id: string): string | undefined;
}

/**
 * Turns inbound messages into agent inputs. It drops repeats, batches messages that arrive close together into one
 * input, lets the owner's messages steer a running turn while background ones queue behind it, and decides who hears
 * the answer: the owner's clients hear answers to the owner's messages, and nothing else.
 */
export class Router implements MessageRouter {
	readonly host: AgentHost;
	/** The conversation its messages go to. Default: the agent's root conversation. */
	readonly conversation: Conversation;
	readonly batchMs: number;
	readonly maxBatch: number;
	private readonly listeners = new Set<(event: RouterEvent) => void>();
	private readonly observers = new Set<(message: ObservedMessage) => void>();
	private readonly records = new Map<string, Record>();
	private readonly pending: { owner?: Pending; background?: Pending } = {};
	private readonly running = new Set<Promise<unknown>>();
	private readonly refuseBackground: (() => string | undefined) | undefined;
	private readonly refuse: (() => string | undefined) | undefined;
	private closed = false;

	constructor(
		host: AgentHost,
		settings: RouterSettings & {
			readonly outbox?: Outbox;
			/** Why background messages are refused now, such as a used-up budget; `undefined` admits them. */
			readonly refuseBackground?: () => string | undefined;
			/** Why every message is refused now, such as a user's used-up budget; `undefined` admits them. */
			readonly refuse?: () => string | undefined;
			readonly conversation?: Conversation;
		} = {},
	) {
		this.host = host;
		this.conversation = settings.conversation ?? host.root;
		this.refuseBackground = settings.refuseBackground;
		this.refuse = settings.refuse;
		this.batchMs = settings.batchMs ?? 800;
		this.maxBatch = settings.maxBatch ?? 4;
		// Its own conversation's messages; the root's router also hears any not sent from a user's conversation.
		settings.outbox?.subscribe((text, conversationId) => {
			const own =
				conversationId === this.conversation.id ||
				(this.conversation.id === host.root.id && !host.isMain(conversationId));
			if (own) this.emit({ type: "message", text });
		});
	}

	/** Listen to what the owner's clients should hear. Returns a function that stops listening. */
	subscribe(listener: (event: RouterEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * See each new message the router takes in, with its text, such as to read the owner's corrections as feedback.
	 * Repeats are not shown again. Returns a function that stops observing.
	 */
	observe(observer: (message: ObservedMessage) => void): () => void {
		this.observers.add(observer);
		return () => this.observers.delete(observer);
	}

	/**
	 * Take in a message and return its ID at once; it is submitted when its batch closes. A repeat of a message the
	 * router has seen returns the same ID and changes nothing.
	 */
	accept(message: InboundMessage): string {
		if (this.closed) throw new Error("the router is closed");
		const id = `${message.channel}:${message.id ?? randomUUID()}`;
		if (this.records.has(id)) return id;
		this.remember(id);
		const priority = message.priority ?? "owner";
		for (const observer of this.observers) {
			try {
				observer({ id, text: message.text, priority });
			} catch {
				// An observer must not stop the message.
			}
		}
		const refused = this.refuse?.() ?? (priority === "background" ? this.refuseBackground?.() : undefined);
		if (refused !== undefined) {
			this.settle(id, { id, status: "unanswered", reason: refused });
			return id;
		}
		if (priority === "owner") this.emit({ type: "accepted", id });
		let batch = this.pending[priority];
		if (batch === undefined) {
			batch = { ids: [], texts: [], firstAt: Date.now() };
			this.pending[priority] = batch;
		}
		batch.ids.push(id);
		batch.texts.push(message.text);
		if (batch.timer !== undefined) clearTimeout(batch.timer);
		// Wait for more until the batch is full, or quiet for batchMs, or three batchMs old.
		const wait = Math.min(this.batchMs, batch.firstAt + 3 * this.batchMs - Date.now());
		if (batch.ids.length >= this.maxBatch || wait <= 0) this.flush(priority);
		else batch.timer = setTimeout(() => this.flush(priority), wait);
		return id;
	}

	/** Where a message stands, or `undefined` for one this process has not seen (or forgot; it keeps the last 1000). */
	status(id: string): MessageStatus | undefined {
		return this.records.get(id)?.status;
	}

	/**
	 * Wait until a message's input is stored, so that it survives a restart from then on: `submitted`, or `unanswered`
	 * when it could not be stored. A channel whose sender retries, such as a webhook, answers it only then.
	 */
	async stored(id: string): Promise<MessageStatus | undefined> {
		return this.records.get(id)?.stored;
	}

	/** The input a message was submitted as, once it is stored; messages of one batch share it. */
	submission(id: string): SubmissionId | undefined {
		return this.records.get(id)?.submissionId;
	}

	/** Wait until a message is answered or cannot be. */
	async wait(id: string): Promise<MessageStatus | undefined> {
		return this.records.get(id)?.settled;
	}

	/** Take no more messages, submit what is batched now, and wait until pi-durable has stored it. */
	async close(): Promise<void> {
		this.closed = true;
		this.flush("owner");
		this.flush("background");
		while (this.running.size > 0) await Promise.allSettled([...this.running]);
	}

	private flush(priority: "owner" | "background"): void {
		const batch = this.pending[priority];
		if (batch === undefined) return;
		this.pending[priority] = undefined;
		if (batch.timer !== undefined) clearTimeout(batch.timer);
		const fail = (error: unknown) => {
			const reason = error instanceof Error ? error.message : String(error);
			for (const id of batch.ids) this.settle(id, { id, status: "unanswered", reason });
		};
		const admitted = this.submit(batch, priority).then(
			(submissionId) => void this.answer(batch, priority, submissionId).catch(fail),
			fail,
		);
		this.running.add(admitted);
		void admitted.finally(() => this.running.delete(admitted));
	}

	/** Admit the batch as one input. Resolves once pi-durable has stored it, so it survives a restart from here on. */
	private async submit(batch: Pending, priority: "owner" | "background"): Promise<SubmissionId> {
		// One message keeps its own request ID, so pi-durable also drops a repeat that arrives after a restart.
		const requestId = batch.ids.length === 1 ? batch.ids[0] : `batch:${batch.ids.join(",")}`;
		const submission = await this.conversation.submit(
			{
				type: "input",
				content: batch.texts.join("\n\n"),
				requestId,
				whenBusy: priority === "owner" ? "steer" : "followUp",
				entry: { kind: "gbot.input", data: { ids: batch.ids, priority } },
			},
			BACKGROUND_CONTEXT,
		);
		for (const id of batch.ids) {
			const record = this.records.get(id);
			if (record !== undefined) record.submissionId = submission.id;
			this.update(id, { id, status: "submitted" });
		}
		return submission.id;
	}

	private async answer(batch: Pending, priority: "owner" | "background", submissionId: SubmissionId): Promise<void> {
		const result = await this.host.waitForSubmission(submissionId, BACKGROUND_CONTEXT, this.conversation);
		for (const id of batch.ids) this.settle(id, toStatus(id, result));
		if (priority !== "owner") return;
		this.emit(
			result.status === "done"
				? { type: "answer", ids: batch.ids, status: "done", text: result.text, answerId: result.answerId }
				: { type: "answer", ids: batch.ids, status: "unanswered", text: result.reason },
		);
	}

	private remember(id: string): void {
		let settle!: (status: MessageStatus) => void;
		const settled = new Promise<MessageStatus>((done) => {
			settle = done;
		});
		let store!: (status: MessageStatus) => void;
		const stored = new Promise<MessageStatus>((done) => {
			store = done;
		});
		this.records.set(id, { status: { id, status: "waiting" }, settled, settle, stored, store });
		if (this.records.size > RECORDS_KEPT) {
			const [oldest] = this.records.keys();
			if (oldest !== undefined) this.records.delete(oldest);
		}
	}

	private update(id: string, status: MessageStatus): void {
		const record = this.records.get(id);
		if (record === undefined) return;
		record.status = status;
		if (status.status === "submitted") record.store(status);
	}

	private settle(id: string, status: MessageStatus): void {
		const record = this.records.get(id);
		if (record === undefined) return;
		record.status = status;
		record.store(status);
		record.settle(status);
	}

	private emit(event: RouterEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// A failing client must not stop the others.
			}
		}
	}
}

function toStatus(id: string, result: AskResult): MessageStatus {
	return result.status === "done"
		? { id, status: "done", text: result.text }
		: {
				id,
				status: "unanswered",
				reason: result.reason,
				...(result.detail === undefined ? {} : { detail: result.detail }),
			};
}
