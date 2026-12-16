// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTool,
	type EntryId,
	type Extension,
	type SubmissionId,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { AgentHost, AskResult } from "./agent-host.ts";
import type { RouterSettings } from "./config.ts";
import type { TurnDefinition } from "./definition.ts";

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
	/**
	 * A known ID with different text: `refuse` (default) throws `MessageConflict`, since a client reused an ID for a new
	 * message; `repeat` takes it as a repeat, for a channel whose IDs come from the sender, such as email, where gbot's
	 * reading of the same message can change between versions.
	 */
	readonly onConflict?: "refuse" | "repeat";
}

/** A message's ID was used before for a message with different text. */
export class MessageConflict extends Error {
	readonly id: string;
	constructor(id: string) {
		super(`message ${id} was sent before with different text; a new message needs a new ID`);
		this.name = "MessageConflict";
		this.id = id;
	}
}

/**
 * Each message the router took in, by conversation and ID, so that a restart loses none and still knows their IDs.
 * `text` is kept until the message is submitted, `request` from the moment its batch is formed: a message with both was
 * on its way to pi-durable, and is submitted again under the same request ID, which pi-durable drops if it arrived.
 */
type LoggedMessage = {
	readonly hash: string;
	readonly priority: "owner" | "background";
	request?: string;
	text?: string;
};

export const MessageLogDoc = defineDoc<{ conversations: { [conversation: string]: { [id: string]: LoggedMessage } } }>({
	kind: "gbot.messages",
	version: 1,
	scope: "session",
	initial: () => ({ conversations: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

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
			/** The definition the turn ran on, for an answer. */
			readonly definition?: TurnDefinition;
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
	| {
			readonly id: string;
			readonly status: "done";
			readonly text: string;
			/** The definition the turn ran on: the agent's model and instructions then, by revision and label. */
			readonly definition?: TurnDefinition;
	  }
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
	/** The text's hash, to tell a repeat from a new message under a used ID. */
	readonly hash: string;
	/** Resolves once the message is in the message log; until then it would not survive a restart. */
	logged: Promise<void>;
	/** For a message restored from the log: settles it from its stored submission, once. */
	restore?: () => void;
	submissionId?: SubmissionId;
	readonly settled: Promise<MessageStatus>;
	settle(status: MessageStatus): void;
	/** Resolves once pi-durable has stored the message's input, or it failed. */
	readonly stored: Promise<MessageStatus>;
	store(status: MessageStatus): void;
}

const RECORDS_KEPT = 1000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());

/** What channels need of a router: `Router` for one conversation, `UserRouters` for an agent's users. */
export interface MessageRouter {
	accept(message: InboundMessage): string;
	status(id: string): MessageStatus | undefined;
	stored(id: string): Promise<MessageStatus | undefined>;
	logged(id: string): Promise<MessageStatus | undefined>;
	submission(id: string): SubmissionId | undefined;
	wait(id: string): Promise<MessageStatus | undefined>;
	subscribe(listener: (event: RouterEvent) => void): () => void;
	observe(observer: (message: ObservedMessage) => void): () => void;
	close(): Promise<void>;
	/** Read back the messages a previous process took in; call it before the first `accept()`. */
	restore(): Promise<void>;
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
	private target: Conversation;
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
		this.target = settings.conversation ?? host.root;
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

	/** The conversation its messages go to. Default: the agent's root conversation. */
	get conversation(): Conversation {
		return this.target;
	}

	/** Submit what is batched now and wait until pi-durable has stored it; the router keeps taking messages. */
	async drain(): Promise<void> {
		this.flush("owner");
		this.flush("background");
		while (this.running.size > 0) await Promise.allSettled([...this.running]);
	}

	/**
	 * Send messages to another conversation from now on, and forget every message taken in for the old one, with its
	 * answer. For a conversation that was erased: `drain()` first, and let no message in between.
	 */
	rebind(conversation: Conversation): void {
		for (const priority of ["owner", "background"] as const) {
			const batch = this.pending[priority];
			if (batch?.timer !== undefined) clearTimeout(batch.timer);
			this.pending[priority] = undefined;
		}
		this.records.clear();
		this.target = conversation;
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
	 * router has seen returns the same ID and changes nothing. A known ID with other text throws `MessageConflict`,
	 * unless the message says `onConflict: "repeat"`.
	 */
	accept(message: InboundMessage): string {
		if (this.closed) throw new Error("the router is closed");
		const id = `${message.channel}:${message.id ?? randomUUID()}`;
		const hash = hashOf(message.text);
		const known = this.records.get(id);
		if (known !== undefined) {
			if (known.hash !== hash && message.onConflict !== "repeat") throw new MessageConflict(id);
			return id;
		}
		const record = this.remember(id, hash);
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
		// Logged before it is announced: from then on a restart submits it, so a client may stop retrying.
		record.logged = this.log({ [id]: { hash, priority, text: message.text } }).then(
			() => {
				if (priority === "owner") this.emit({ type: "accepted", id });
			},
			(error: unknown) => {
				this.settle(id, {
					id,
					status: "unanswered",
					reason: error instanceof Error ? error.message : String(error),
				});
			},
		);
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

	/**
	 * Wait until a message is in the message log, so that a restart submits it: `waiting` or later, or `unanswered`
	 * when it could not be logged. Quicker than `stored()`, which also waits for its batch.
	 */
	async logged(id: string): Promise<MessageStatus | undefined> {
		const record = this.records.get(id);
		if (record === undefined) return undefined;
		await record.logged;
		return record.status;
	}

	/** The input a message was submitted as, once it is stored; messages of one batch share it. */
	submission(id: string): SubmissionId | undefined {
		return this.records.get(id)?.submissionId;
	}

	/** Wait until a message is answered or cannot be. */
	async wait(id: string): Promise<MessageStatus | undefined> {
		const record = this.records.get(id);
		record?.restore?.();
		return record?.settled;
	}

	/**
	 * Read back the messages a previous process took in: those it answered or submitted are known again, so a retry
	 * gets their answer, and those it still held are submitted now. Call it once, before the first `accept()`.
	 */
	async restore(): Promise<void> {
		const log = await this.host.harness.snapshot(MessageLogDoc, BACKGROUND_CONTEXT);
		const messages = Object.entries(log?.conversations[String(this.conversation.id)] ?? {});
		const batches = new Map<string, { ids: string[]; texts: string[]; priority: "owner" | "background" }>();
		for (const [id, message] of messages) {
			if (this.records.has(id)) continue;
			const record = this.remember(id, message.hash);
			if (message.text === undefined) {
				// Submitted: its answer is read from storage the first time someone asks, or soon after start.
				const request = message.request ?? id;
				record.restore = () => {
					record.restore = undefined;
					this.update(id, { id, status: "submitted" });
					void this.answerStored(id, request).catch((error: unknown) => {
						const reason = error instanceof Error ? error.message : String(error);
						this.settle(id, { id, status: "unanswered", reason });
					});
				};
				continue;
			}
			// On its way: submit it again as it was, in the batch it was in, or in a new one if it had none.
			const key = message.request ?? `held:${message.priority}`;
			const batch = batches.get(key) ?? { ids: [], texts: [], priority: message.priority };
			batch.ids.push(id);
			batch.texts.push(message.text);
			batches.set(key, batch);
		}
		for (const [key, batch] of batches) {
			if (key.startsWith("held:")) {
				for (let start = 0; start < batch.ids.length; start += this.maxBatch) {
					this.submitBatch(
						{
							ids: batch.ids.slice(start, start + this.maxBatch),
							texts: batch.texts.slice(start, start + this.maxBatch),
							firstAt: Date.now(),
						},
						batch.priority,
					);
				}
			} else this.submitBatch({ ids: batch.ids, texts: batch.texts, firstAt: Date.now() }, batch.priority, key);
		}
		// The rest settle in the background, a few at a time, so a client polling after a restart sees `done`. Not in
		// `running`: closing waits for what is being stored, not for answers.
		const restoring = [...this.records.values()].filter((record) => record.restore !== undefined);
		void (async () => {
			for (let start = 0; start < restoring.length && !this.closed; start += 8) {
				const chunk = restoring.slice(start, start + 8);
				for (const record of chunk) record.restore?.();
				// One still being answered must not hold up the rest.
				await Promise.all(chunk.map((record) => Promise.race([record.settled, pause(1_000)])));
			}
		})();
	}

	/** The IDs of the messages it knows, oldest first. */
	ids(): string[] {
		return [...this.records.keys()];
	}

	/** Settle a message restored from the log from its stored submission. */
	private async answerStored(id: string, request: string): Promise<void> {
		const submission = await this.conversation.commit(
			(tx) => tx.submissionByRequest(this.conversation.id, request),
			BACKGROUND_CONTEXT,
		);
		if (submission === undefined) {
			this.settle(id, { id, status: "unanswered", reason: "not_found" });
			return;
		}
		const record = this.records.get(id);
		if (record !== undefined) record.submissionId = submission.id;
		const result = await this.host.waitForSubmission(submission.id, BACKGROUND_CONTEXT, this.conversation);
		this.settle(id, toStatus(id, result));
	}

	/** Write messages into the log, and forget the oldest submitted ones beyond what the router keeps. */
	private log(changes: { [id: string]: LoggedMessage | ((message: LoggedMessage) => void) }): Promise<void> {
		const conversation = String(this.conversation.id);
		const written = this.conversation.commit(async (tx) => {
			const log = await tx.doc(MessageLogDoc);
			if (log.conversations[conversation] === undefined) log.conversations[conversation] = {};
			const messages = log.conversations[conversation] as { [id: string]: LoggedMessage };
			for (const [id, change] of Object.entries(changes)) {
				if (typeof change !== "function") messages[id] = change;
				else if (messages[id] !== undefined) change(messages[id]);
			}
			const ids = Object.keys(messages);
			for (const old of ids.slice(0, Math.max(0, ids.length - RECORDS_KEPT))) {
				if (messages[old]?.text === undefined) delete messages[old];
			}
		}, BACKGROUND_CONTEXT);
		this.running.add(written);
		void written.catch(() => undefined).finally(() => this.running.delete(written));
		return written;
	}

	/** Take no more messages, submit what is batched now, and wait until pi-durable has stored it. */
	async close(): Promise<void> {
		this.closed = true;
		await this.drain();
	}

	private flush(priority: "owner" | "background"): void {
		const batch = this.pending[priority];
		if (batch === undefined) return;
		this.pending[priority] = undefined;
		if (batch.timer !== undefined) clearTimeout(batch.timer);
		this.submitBatch(batch, priority);
	}

	/** Submit a batch, under `request` when it was formed before a restart, and answer it. */
	private submitBatch(batch: Pending, priority: "owner" | "background", request?: string): void {
		const fail = (error: unknown) => {
			const reason = error instanceof Error ? error.message : String(error);
			for (const id of batch.ids) this.settle(id, { id, status: "unanswered", reason });
		};
		const admitted = this.submit(batch, priority, request).then(
			(submitted) => void this.answer(submitted.batch, priority, submitted.id).catch(fail),
			fail,
		);
		this.running.add(admitted);
		void admitted.finally(() => this.running.delete(admitted));
	}

	/** Admit the batch as one input. Resolves once pi-durable has stored it. */
	private async submit(
		batch: Pending,
		priority: "owner" | "background",
		request?: string,
	): Promise<{ id: SubmissionId; batch: Pending }> {
		// Messages not logged are not submitted: a refused one never is, and one whose log write failed is unanswered.
		await Promise.all(batch.ids.map((id) => this.records.get(id)?.logged));
		const live = batch.ids
			.map((id, index) => ({ id, text: batch.texts[index] as string }))
			.filter(({ id }) => this.records.get(id)?.status.status === "waiting" || request !== undefined);
		if (live.length === 0) throw new Error("no message of the batch could be logged");
		batch = { ...batch, ids: live.map(({ id }) => id), texts: live.map(({ text }) => text) };
		// One message keeps its own request ID. The log names the batch's before it is submitted, so after a crash
		// in between it is submitted again under the same one, and pi-durable drops it if it arrived.
		const requestId = request ?? (batch.ids.length === 1 ? (batch.ids[0] as string) : `batch:${batch.ids.join(",")}`);
		await this.log(
			Object.fromEntries(
				batch.ids.map((id) => [
					id,
					(message: LoggedMessage) => {
						message.request = requestId;
					},
				]),
			),
		);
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
		// Stored by pi-durable now: the log keeps only what tells a retry apart.
		await this.log(
			Object.fromEntries(
				batch.ids.map((id) => [
					id,
					(message: LoggedMessage) => {
						delete message.text;
					},
				]),
			),
		);
		return { id: submission.id, batch };
	}

	private async answer(batch: Pending, priority: "owner" | "background", submissionId: SubmissionId): Promise<void> {
		const result = await this.host.waitForSubmission(submissionId, BACKGROUND_CONTEXT, this.conversation);
		for (const id of batch.ids) this.settle(id, toStatus(id, result));
		if (priority !== "owner") return;
		this.emit(
			result.status === "done"
				? {
						type: "answer",
						ids: batch.ids,
						status: "done",
						text: result.text,
						answerId: result.answerId,
						...(result.definition === undefined ? {} : { definition: result.definition }),
					}
				: { type: "answer", ids: batch.ids, status: "unanswered", text: result.reason },
		);
	}

	private remember(id: string, hash: string): Record {
		let settle!: (status: MessageStatus) => void;
		const settled = new Promise<MessageStatus>((done) => {
			settle = done;
		});
		let store!: (status: MessageStatus) => void;
		const stored = new Promise<MessageStatus>((done) => {
			store = done;
		});
		const record: Record = {
			status: { id, status: "waiting" },
			hash,
			logged: Promise.resolve(),
			settled,
			settle,
			stored,
			store,
		};
		this.records.set(id, record);
		if (this.records.size > RECORDS_KEPT) {
			const [oldest] = this.records.keys();
			if (oldest !== undefined) this.records.delete(oldest);
		}
		return record;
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
		? {
				id,
				status: "done",
				text: result.text,
				...(result.definition === undefined ? {} : { definition: result.definition }),
			}
		: {
				id,
				status: "unanswered",
				reason: result.reason,
				...(result.detail === undefined ? {} : { detail: result.detail }),
			};
}
