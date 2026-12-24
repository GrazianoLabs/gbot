// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Durable delivery of what the email and Telegram channels send: each reply or notification is a pi-durable task, so it
// is sent after a restart and retried after a failed send. See "Delivery" in docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	defineTask,
	type EntryId,
	type Extension,
	type SubmissionId,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import type { AgentHost } from "./agent-host.ts";

/** Where a channel sends one message, such as an email's recipient and subject: plain JSON. */
export type DeliveryTarget = { readonly [key: string]: string | number | null };

/** What one delivery task sends: the answer to an input, or a given text. */
export interface DeliveryInput {
	/** The channel that sends it, such as `email` or `telegram`. */
	readonly channel: string;
	readonly target: DeliveryTarget;
	/**
	 * Deliveries with the same channel and key go to the same place, so one answer is sent there once. Default: the
	 * target. Telegram keys by chat, so the answer to two quick messages is sent once, as a reply to the first.
	 */
	readonly key?: string;
	/** Send the answer to this input, once it is answered. */
	readonly submissionId?: SubmissionId;
	/** Or send this text now, such as a `send_to_user` message. */
	readonly text?: string;
}

/** How a delivery ended. */
export interface DeliveryResult {
	readonly sent: boolean;
	readonly answerId?: EntryId;
	/** Why it was not sent: the last error, or that the same answer already went to the same target. */
	readonly reason?: string;
}

/** Sends one message to a target; throws when the send failed and is worth retrying. */
export type DeliverySender = (target: DeliveryTarget, text: string) => Promise<void>;
type RegisteredSender = (target: DeliveryTarget, text: string, taskId: string) => Promise<void>;

type Checkpoint = { phase: "wait" } | { phase: "send"; text: string; answerId: EntryId | null; attempt: number };

/** Waits between attempts, in ms: 10 s, 1 min, 5 min, 15 min, 1 h, 3 h, 6 h, 12 h; then it gives up (about 22 h). */
export const RETRY_DELAYS_MS: readonly number[] = [
	10_000, 60_000, 300_000, 900_000, 3_600_000, 10_800_000, 21_600_000, 43_200_000,
];

export interface DeliveryOptions {
	/** Waits between attempts; a delivery gives up after the last. Default `RETRY_DELAYS_MS`. */
	readonly retryDelaysMs?: readonly number[];
	/** Lines worth logging: failed attempts, and deliveries given up. */
	readonly onLog?: (line: string) => void;
}

/**
 * Durable delivery for an agent's channels. Make one, pass `delivery.extension` to the agent, `attach()` the open
 * host, and let each channel `register()` its sender. A delivery task waits for its input's answer (across restarts),
 * sends it, and retries a failed send with backoff.
 */
export class Delivery {
	readonly extension: Extension;
	private readonly senders = new Map<string, RegisteredSender>();
	private readonly senderWaiters = new Map<string, (() => void)[]>();
	private host?: AgentHost;
	private readonly hostReady: Promise<AgentHost>;
	private resolveHost!: (host: AgentHost) => void;
	private readonly task;

	constructor(options: DeliveryOptions = {}) {
		this.hostReady = new Promise((resolve) => {
			this.resolveHost = resolve;
		});
		const delays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
		const log = (line: string) => options.onLog?.(line);
		this.task = defineTask<DeliveryInput, Checkpoint, DeliveryResult>({
			name: "gbot.delivery",
			version: 1,
			initial: (input) =>
				input.text !== undefined
					? { phase: "send", text: input.text, answerId: null, attempt: 0 }
					: { phase: "wait" },
			phases: {
				wait: async (task, runtime, context) => {
					const host = await abortable(this.hostReady, runtime.signal);
					const result = await abortable(
						host.waitForSubmission(task.input.submissionId as SubmissionId, context),
						runtime.signal,
					);
					const text = result.status === "done" ? result.text : `I could not answer this: ${result.reason}`;
					const answerId = result.status === "done" ? (result.answerId ?? null) : null;
					await runtime.commit(async (tx) => {
						// A steer and the input it joined share one answer: send it to each target once.
						if (
							answerId !== null &&
							(await sentElsewhere(tx, this.task.definition.name, task.id, task.input, answerId))
						) {
							return {
								status: "terminal",
								outcome: { status: "completed", result: { sent: false, answerId, reason: "already sent" } },
							};
						}
						return { status: "running", checkpoint: { phase: "send", text, answerId, attempt: 0 } };
					}, context);
				},
				send: async (task, runtime, context) => {
					const checkpoint = task.state.checkpoint as Extract<Checkpoint, { phase: "send" }>;
					const send = await abortable(this.sender(task.input.channel), runtime.signal);
					const answerId = checkpoint.answerId ?? undefined;
					// The phase's span: which channel, which attempt, and how it went.
					const span = context.telemetry;
					const channel = task.input.channel;
					span.setAttributes({ "gbot.channel": channel, "gbot.delivery.attempt": checkpoint.attempt + 1 });
					const count = (outcome: "sent" | "retry" | "gave_up") => {
						span.setAttributes({ "gbot.delivery.outcome": outcome });
						span.metrics
							?.counter("gbot.deliveries", { description: "Delivery attempts" })
							.add(1, { channel, outcome });
					};
					try {
						await send(task.input.target, checkpoint.text, String(task.id));
					} catch (error) {
						if (runtime.signal.aborted) throw error;
						const reason = error instanceof Error ? error.message : String(error);
						const delay = delays[checkpoint.attempt];
						count(delay === undefined ? "gave_up" : "retry");
						if (delay === undefined) {
							log(`${task.input.channel}: gave up after ${checkpoint.attempt + 1} attempts: ${reason}`);
							await runtime.commit(
								() => ({
									status: "terminal",
									outcome: { status: "completed", result: { sent: false, answerId, reason } },
								}),
								context,
							);
							return;
						}
						log(
							`${task.input.channel}: sending failed (attempt ${checkpoint.attempt + 1}), retrying in ${formatDelay(delay)}: ${reason}`,
						);
						await runtime.sleepUntil(
							runtime.now() + delay,
							{ ...checkpoint, attempt: checkpoint.attempt + 1 },
							context,
						);
						return;
					}
					count("sent");
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: { sent: true, answerId } } }),
						context,
					);
				},
			},
			abort: (_task, runtime, context) =>
				runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
		});
		this.extension = defineExtension({ name: "gbot.delivery", tasks: [this.task] });
	}

	/** Bind to the open host. Deliveries left by an earlier process start sending once their channel registers. */
	attach(host: AgentHost): void {
		this.host = host;
		this.resolveHost(host);
	}

	/** Let a channel's deliveries go out through `send`. */
	register(channel: string, send: RegisteredSender): void {
		this.senders.set(channel, send);
		for (const wake of this.senderWaiters.get(channel) ?? []) wake();
		this.senderWaiters.delete(channel);
	}

	/**
	 * Store a delivery; it is sent even if the process stops before it is. For an input's answer, a second call for the
	 * same input and target, such as for a retried webhook or a batch's other message, stores nothing.
	 */
	async deliver(
		input: DeliveryInput,
		context: Context = BACKGROUND_CONTEXT,
	): Promise<TaskId<DeliveryResult> | undefined> {
		const host = this.host;
		if (host === undefined) throw new Error("delivery: attach() the host first");
		const name = this.task.definition.name;
		return host.root.commit(async (tx) => {
			if (input.submissionId !== undefined && (await findDelivery(tx, name, input)) !== undefined) return undefined;
			return tx.createTask(this.task, input, { ownership: { kind: "conversation" }, background: true });
		}, context);
	}

	/** Store a delivery of a given text in a commit of your own, such as one that also stores what it tells about. */
	async create(tx: Tx, input: DeliveryInput & { readonly text: string }): Promise<TaskId<DeliveryResult>> {
		return tx.createTask(this.task, input, { ownership: { kind: "conversation" }, background: true });
	}

	/** Wait until a delivery has been sent, given up, or skipped. */
	async wait(id: TaskId<DeliveryResult>, context: Context = BACKGROUND_CONTEXT): Promise<DeliveryResult | undefined> {
		const host = this.host;
		if (host === undefined) throw new Error("delivery: attach() the host first");
		const settled = await host.waitForTask(id, context);
		const outcome = settled.state.outcome;
		return outcome.status === "completed" ? outcome.result : undefined;
	}

	private sender(channel: string): Promise<RegisteredSender> {
		const send = this.senders.get(channel);
		if (send !== undefined) return Promise.resolve(send);
		return new Promise((resolve) => {
			const waiters = this.senderWaiters.get(channel) ?? [];
			waiters.push(() => resolve(this.senders.get(channel) as DeliverySender));
			this.senderWaiters.set(channel, waiters);
		});
	}
}

type ScannedTask = Awaited<ReturnType<Tx["scanTasks"]>>["items"][number];

async function eachDelivery(
	tx: Tx,
	name: string,
	visit: (record: ScannedTask) => boolean,
): Promise<ScannedTask | undefined> {
	let cursor: Parameters<Tx["scanTasks"]>[2];
	do {
		const page = await tx.scanTasks({ kind: name }, 100, cursor);
		for (const record of page.items) if (visit(record)) return record;
		cursor = page.next;
	} while (cursor !== undefined);
	return undefined;
}

const keyOf = (input: DeliveryInput) => input.key ?? JSON.stringify(input.target);
const sameTarget = (a: DeliveryInput, b: DeliveryInput) => a.channel === b.channel && keyOf(a) === keyOf(b);

/** A delivery of the same input to the same target. */
function findDelivery(tx: Tx, name: string, input: DeliveryInput): Promise<ScannedTask | undefined> {
	return eachDelivery(tx, name, (record) => {
		const other = record.input as unknown as DeliveryInput;
		return other.submissionId === input.submissionId && sameTarget(other, input);
	});
}

/** Whether another delivery already has (or is sending) this answer for the same target. */
async function sentElsewhere(
	tx: Tx,
	name: string,
	self: TaskId,
	input: DeliveryInput,
	answerId: EntryId,
): Promise<boolean> {
	const found = await eachDelivery(tx, name, (record) => {
		if (record.id === self || !sameTarget(record.input as unknown as DeliveryInput, input)) return false;
		const state = record.state as unknown as {
			status: string;
			checkpoint?: Checkpoint;
			outcome?: { status: string; result?: DeliveryResult };
		};
		if (state.status === "terminal")
			return state.outcome?.result?.sent === true && state.outcome.result.answerId === answerId;
		return state.checkpoint?.phase === "send" && state.checkpoint.answerId === answerId;
	});
	return found !== undefined;
}

function formatDelay(ms: number): string {
	if (ms < 1000) return `${ms} ms`;
	if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
	if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
	return `${Math.round(ms / 3_600_000)} h`;
}

/** Reject when the invocation ends, so a phase never outlives it. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", stop);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", stop);
				reject(error);
			},
		);
	});
}
