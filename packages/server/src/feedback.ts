// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Feedback on the agent's live turns: the owner's thumbs up or down (Telegram buttons, an email reply of +1 or -1,
// `POST /v1/feedback`, `/good` and `/bad` in `gbot chat`), implicit signals (an approval granted or denied, a next
// message that reads like a correction), and an opt-in nightly judge of a sample of the day's turns. They are kept in
// the agent's storage, keyed by the turn they judge, and the rollout export turns them into each turn's `reward`. See
// "Feedback and online evaluation" in docs/PROGRAMMERS_MANUAL.md.

import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import { defineDoc, type ModelRef } from "@earendil-works/pi-durable";
import type { AgentHost } from "./agent-host.ts";
import type { ApprovalRequest } from "./approvals.ts";
import type { JobCompletion } from "./generation-routing.ts";
import { type Criterion, judgeRollout } from "./judges.ts";
import { exportRollouts, type Rollout } from "./rollouts.ts";
import type { MessageRouter } from "./router.ts";
import { dayOf } from "./usage.ts";

/**
 * The turn a signal is about: the router's ID of a message the turn answered (such as `telegram:4711`), an entry of
 * the turn (its input or its answer, as `gbot chat` knows it), or a time during the turn (an approval request's).
 */
export type TurnRef = { readonly message: string } | { readonly entry: number } | { readonly at: string };

/** `explicit`: the owner said so. `implicit`: read from what the owner did. `judge`: the online judge's score. */
export type FeedbackKind = "explicit" | "implicit" | "judge";

/** One piece of feedback on a turn. */
export type FeedbackSignal = {
	/** From 0 (bad) to 1 (good). A thumbs up is 1, a thumbs down 0. */
	readonly score: number;
	readonly kind: FeedbackKind;
	/** Where it came from: `telegram`, `email`, `api`, `chat`, `approval`, `correction`, or `judge`. */
	readonly source: string;
	/** Its weight in the turn's reward: 1 for explicit feedback, `implicitWeight` for implicit signals. */
	readonly weight: number;
	readonly at: string;
	/** The owner's words, the approval's code, or the judge's reasons. */
	readonly note?: string;
};

/** The signals on one turn, as stored. */
export type TurnFeedback = {
	readonly ref: TurnRef;
	readonly signals: FeedbackSignal[];
};

type Store = {
	attempts?: Record<string, Record<string, JsonValue>>;
	turns: Record<string, TurnFeedback>;
	/** Days the online judge has done, `YYYY-MM-DD`, newest last. */
	judged: string[];
};

export const FeedbackDoc = defineDoc<Store>({
	kind: "gbot.feedback",
	version: 1,
	scope: "session",
	initial: () => ({ turns: {}, judged: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

/** Turns with feedback kept; the oldest are forgotten beyond this. */
const TURNS_KEPT = 5000;
const DAYS_KEPT = 60;
export const DEFAULT_IMPLICIT_WEIGHT = 0.3;
export const DEFAULT_ONLINE_JUDGE_MODEL: ModelRef = { provider: "anthropic", modelId: "claude-haiku-5-5" };
export const DEFAULT_ONLINE_RUBRIC =
	"The agent did what the user asked: its answer is correct, complete and to the point, it used its tools when they " +
	"were needed and only as far as needed, and it took no action the user did not want. 1 for a turn a careful owner " +
	"would be glad of, 0 for one they would have to redo or undo.";
/** How long after an answer the owner's next message can count as a correction of it. */
const CORRECTION_WINDOW_MS = 30 * 60_000;

export interface OnlineJudgeSettings {
	/** The share of the day's turns the judge reads, from 0 to 1. Default 0.1. */
	readonly sample?: number;
	/** Default Claude Haiku 5.5. */
	readonly model?: ModelRef;
	/** What a good turn is. Default: `DEFAULT_ONLINE_RUBRIC`. */
	readonly rubric?: string | readonly Criterion[];
	/** When the judge reads yesterday's turns, `HH:MM` in the server's time zone. Default `03:00`. */
	readonly at?: string;
}

export interface FeedbackSettings {
	/** Thumbs up and down buttons under the agent's Telegram answers. Default true. */
	readonly buttons?: boolean;
	/** A line under the agent's email answers: `Reply +1 or -1 to rate this answer.` Default false. */
	readonly emailHint?: boolean;
	/** Read approvals and corrections as feedback. Default true. */
	readonly implicit?: boolean;
	/** The weight of an implicit signal, next to 1 for the owner's thumbs. Default 0.3. */
	readonly implicitWeight?: number;
	/**
	 * Every night, judge a sample of yesterday's turns with a rubric. Off unless set; its requests count against the
	 * agent's daily budget, and it skips a day when the budget is used up.
	 */
	readonly judge?: OnlineJudgeSettings;
}

export interface FeedbackOptions extends FeedbackSettings {
	readonly routeJob?: JobCompletion;
	/** The agent's name, for the online judge's rollouts. */
	readonly agent: string;
	/** The models the online judge uses. */
	readonly models?: Models;
	/** Charges the online judge's requests to the agent's daily budget, and tells it whether that is used up. */
	readonly budget?: { readonly over: boolean; charge(usd: number, model: string): void };
	readonly onLog?: (line: string) => void;
	readonly now?: () => number;
}

/** How the turn's reward was found, for `gbot.reward` in the export. */
export interface RewardInfo {
	/** `feedback`: the owner's thumbs (and any implicit signals); `implicit`: implicit signals only; `judge`. */
	readonly source: "feedback" | "implicit" | "judge";
	readonly signals: readonly FeedbackSignal[];
}

/**
 * A turn's reward from its signals: the weighted mean of the owner's signals (thumbs weigh 1, implicit ones less),
 * else the latest judge score, else `null`.
 */
export function rewardOf(signals: readonly FeedbackSignal[]): { reward: number | null; info?: RewardInfo } {
	if (signals.length === 0) return { reward: null };
	const owner = signals.filter((signal) => signal.kind !== "judge");
	const weight = owner.reduce((sum, signal) => sum + signal.weight, 0);
	if (owner.length > 0 && weight > 0) {
		const reward = owner.reduce((sum, signal) => sum + signal.score * signal.weight, 0) / weight;
		const source = owner.some((signal) => signal.kind === "explicit") ? "feedback" : "implicit";
		return { reward: Math.round(reward * 1000) / 1000, info: { source, signals } };
	}
	const judged = signals.filter((signal) => signal.kind === "judge").at(-1);
	if (judged === undefined) return { reward: null };
	return { reward: judged.score, info: { source: "judge", signals } };
}

/** Whether an owner's message reads like a correction of the answer before it. */
export function looksLikeCorrection(text: string): boolean {
	const start = text.trim().toLowerCase().slice(0, 80);
	return /^(no\b|nope\b|wrong\b|incorrect\b|not quite\b|not what i\b|that'?s (not|wrong|incorrect)\b|that is (not|wrong)\b|you (misunderstood|got it wrong|forgot)\b|i (said|meant|asked( you)?)\b|actually[,!]|try again\b|you didn'?t\b|stop\b|undo\b)/.test(
		start,
	);
}

/** A thumbs up or down as words: `+1`, `-1`, `good`, `bad`, 👍, 👎; `undefined` for anything else. */
export function thumbs(text: string): 1 | 0 | undefined {
	const word = text.trim().toLowerCase();
	if (/^(\+1|👍|good|\/good|thumbs up)$/u.test(word)) return 1;
	if (/^(-1|👎|bad|\/bad|thumbs down)$/u.test(word)) return 0;
	return undefined;
}

/**
 * The feedback of one agent. Make one, `attach()` the open host, and hand it to the channels; `watch()` the router
 * and the approvals for implicit signals, and `start()` the online judge.
 */
export class Feedback {
	readonly options: FeedbackOptions;
	private host?: AgentHost;
	/** Each user's last answer, by user name (`""` for an agent without `users`). */
	private readonly lastAnswers = new Map<string, { ids: readonly string[]; at: number }>();
	private readonly stops: (() => void)[] = [];
	private timer: NodeJS.Timeout | undefined;
	private judging: Promise<unknown> = Promise.resolve();

	constructor(options: FeedbackOptions) {
		const weight = options.implicitWeight;
		if (weight !== undefined && !(weight >= 0 && weight <= 1)) {
			throw new TypeError("feedback.implicitWeight must be from 0 to 1");
		}
		const sample = options.judge?.sample;
		if (sample !== undefined && !(sample >= 0 && sample <= 1)) {
			throw new TypeError("feedback.judge.sample must be from 0 to 1");
		}
		if (options.judge?.at !== undefined && parseClock(options.judge.at) === undefined) {
			throw new TypeError(`feedback.judge.at must be HH:MM, not ${options.judge.at}`);
		}
		this.options = options;
	}

	/** Show thumbs buttons under Telegram answers. */
	get buttons(): boolean {
		return this.options.buttons ?? true;
	}

	/** Bind to the open host. */
	attach(host: AgentHost): void {
		this.host = host;
	}

	/**
	 * Record a signal on a turn. The owner's latest thumbs on a turn replaces their earlier one; implicit and judge
	 * signals add up. Returns the stored signal.
	 */
	async record(
		ref: TurnRef,
		signal: { readonly score: number; readonly kind?: FeedbackKind; readonly source: string; readonly note?: string },
		context: Context = BACKGROUND_CONTEXT,
	): Promise<FeedbackSignal> {
		if (!(signal.score >= 0 && signal.score <= 1)) throw new RangeError("a feedback score is from 0 to 1");
		const key = refKey(ref);
		const kind = signal.kind ?? "explicit";
		const stored: FeedbackSignal = {
			score: signal.score,
			kind,
			source: signal.source,
			weight: kind === "implicit" ? (this.options.implicitWeight ?? DEFAULT_IMPLICIT_WEIGHT) : 1,
			at: new Date(this.now()).toISOString(),
			...(signal.note === undefined || signal.note.trim() === "" ? {} : { note: signal.note.trim().slice(0, 2000) }),
		};
		await this.requireHost().root.commit(async (tx) => {
			const store = await tx.doc(FeedbackDoc);
			const before = store.turns[key]?.signals ?? [];
			const kept = kind === "explicit" ? before.filter((item) => item.kind !== "explicit") : before;
			store.turns[key] = { ref: copyRef(ref), signals: [...kept, stored] };
			const keys = Object.keys(store.turns);
			for (const old of keys.slice(0, Math.max(0, keys.length - TURNS_KEPT))) delete store.turns[old];
		}, context);
		this.options.onLog?.(`feedback: ${kind} ${stored.score} on ${key} (${signal.source})`);
		return stored;
	}

	/** Every turn's feedback, oldest first. */
	async list(context: Context = BACKGROUND_CONTEXT): Promise<TurnFeedback[]> {
		const store = await this.requireHost().harness.snapshot(FeedbackDoc, context);
		return Object.values(store?.turns ?? {});
	}

	/**
	 * Read implicit signals: an approval the owner grants (1) or denies (0) is a signal on the turn that asked, and an
	 * owner's message that reads like a correction, within 30 minutes of an answer, is a 0 on that answer's turn.
	 */
	watch(sources: {
		readonly router?: MessageRouter;
		readonly approvals?: { onDecided(listener: (request: ApprovalRequest) => void): () => void };
	}): void {
		if (this.options.implicit === false) return;
		const router = sources.router;
		if (router !== undefined) {
			this.stops.push(
				router.subscribe((event) => {
					if (event.type === "answer" && event.status === "done") {
						this.lastAnswers.set(event.user ?? "", { ids: event.ids, at: this.now() });
					}
				}),
				router.observe((message) => {
					if (message.priority === "owner")
						void this.ownerMessage(message.text, undefined, message.user).catch(() => undefined);
				}),
			);
		}
		const approvals = sources.approvals;
		if (approvals !== undefined) {
			this.stops.push(
				approvals.onDecided((request) => {
					if (request.status !== "approved" && request.status !== "denied") return;
					// Only the owner's own answers: not a timeout, nor a simulated owner in an eval.
					if (request.decidedBy === "timeout" || request.decidedBy === "eval") return;
					void this.record(
						{ at: request.createdAt },
						{
							score: request.status === "approved" ? 1 : 0,
							kind: "implicit",
							source: "approval",
							note: `${request.code} ${request.tool} ${request.status}`,
						},
					).catch(() => undefined);
				}),
			);
		}
	}

	/**
	 * An owner's message: a correction of the last answer is a 0 on its turn. `gbot chat`, which has no router, passes
	 * the turn it answered last.
	 */
	async ownerMessage(text: string, previous?: TurnRef, user = ""): Promise<boolean> {
		if (this.options.implicit === false || thumbs(text) !== undefined || !looksLikeCorrection(text)) return false;
		let ref = previous;
		if (ref === undefined) {
			const last = this.lastAnswers.get(user);
			const id = last?.ids[0];
			if (last === undefined || id === undefined || this.now() - last.at > CORRECTION_WINDOW_MS) return false;
			ref = { message: id };
		}
		await this.record(ref, { score: 0, kind: "implicit", source: "correction", note: text.slice(0, 200) });
		return true;
	}

	/** Schedule the online judge, when `judge` is set: each night at `judge.at`, and once now for a missed night. */
	start(): void {
		if (this.options.judge === undefined || this.timer !== undefined) return;
		const [hours, minutes] = parseClock(this.options.judge.at ?? "03:00") as [number, number];
		const schedule = () => {
			const now = new Date(this.now());
			const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes);
			if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
			this.timer = setTimeout(
				() => {
					this.judging = this.judging.then(() => this.judgeDay(yesterday(this.now())).catch(this.logError));
					schedule();
				},
				Math.min(next.getTime() - now.getTime(), 2 ** 31 - 1),
			);
			this.timer.unref?.();
		};
		schedule();
		// A night missed while the server was down: judge it now.
		const now = new Date(this.now());
		if (now.getHours() * 60 + now.getMinutes() >= hours * 60 + minutes) {
			this.judging = this.judging.then(() =>
				this.judgeDay(yesterday(this.now()), { once: true }).catch(this.logError),
			);
		}
	}

	/**
	 * Judge a sample of one day's turns (`YYYY-MM-DD`, server time) and record each score as a `judge` signal. With
	 * `once`, a day already judged is skipped. Returns the turns judged and what the judge cost.
	 */
	async judgeDay(
		day: string,
		options: { readonly once?: boolean; readonly context?: Context } = {},
	): Promise<{ judged: number; costUsd: number; skipped?: string }> {
		const settings = this.options.judge ?? {};
		const context = options.context ?? BACKGROUND_CONTEXT;
		const host = this.requireHost();
		const models = this.options.models;
		if (models === undefined) throw new Error("feedback: the online judge needs `models`");
		const store = await host.harness.snapshot(FeedbackDoc, context);
		if (options.once === true && store?.judged.includes(day))
			return { judged: 0, costUsd: 0, skipped: "done already" };
		if (this.overBudget()) {
			this.options.onLog?.(`feedback: the daily budget is used up; the judge skips ${day}`);
			return { judged: 0, costUsd: 0, skipped: "the daily budget is used up" };
		}
		const [year, month, date] = day.split("-").map(Number) as [number, number, number];
		const since = new Date(year, month - 1, date);
		const until = new Date(year, month - 1, date + 1);
		const { rollouts } = await exportRollouts(host.root, { agent: this.options.agent, since, until }, context);
		const sample = settings.sample ?? 0.1;
		const judged = new Set(
			Object.entries(store?.turns ?? {})
				.filter(([, turn]) => turn.signals.some((signal) => signal.kind === "judge"))
				.map(([key]) => key),
		);
		let count = 0;
		let costUsd = 0;
		for (const rollout of rollouts) {
			const ref = { entry: rollout.gbot.input_entry_id };
			if (judged.has(refKey(ref)) || !sampled(rollout, sample)) continue;
			if (this.overBudget()) break;
			// The nightly judge has no pi-durable task. Use a first-write journal per input.
			const id = `judge/${ref.entry}`;
			const complete = this.options.routeJob?.(
				"feedbackJudge",
				{
					taskId: id,
					now: () => this.now(),
					memo: (async (key: string, ...rest: unknown[]) => {
						if (rest.length === 1)
							return (await host.harness.snapshot(FeedbackDoc, context))?.attempts?.[id]?.[key];
						return host.root.commit(async (tx) => {
							const doc = await tx.doc(FeedbackDoc);
							doc.attempts ??= {};
							doc.attempts[id] ??= {};
							const journal = doc.attempts[id];
							journal[key] ??= rest[0] as JsonValue;
							return JSON.parse(JSON.stringify(journal[key]));
						}, context);
					}) as import("@earendil-works/pi-durable").HookApi["memo"],
				},
				context,
			);
			const verdict = await judgeRollout(rollout, settings.rubric ?? DEFAULT_ONLINE_RUBRIC, models, {
				model: settings.model ?? DEFAULT_ONLINE_JUDGE_MODEL,
				complete,
			});
			costUsd += verdict.costUsd;
			this.options.budget?.charge(verdict.costUsd, verdict.model);
			await this.record(
				ref,
				{ score: verdict.score, kind: "judge", source: "judge", note: verdict.reason },
				context,
			);
			if (complete)
				await host.root.commit(async (tx) => {
					const doc = await tx.doc(FeedbackDoc);
					if (doc.attempts) delete doc.attempts[id];
				}, context);
			count++;
		}
		await host.root.commit(async (tx) => {
			const doc = await tx.doc(FeedbackDoc);
			doc.judged = [...doc.judged.filter((item) => item !== day), day].slice(-DAYS_KEPT);
		}, context);
		this.options.onLog?.(
			`feedback: the judge read ${count} of ${rollouts.length} turns of ${day} ($${costUsd.toFixed(4)})`,
		);
		return { judged: count, costUsd };
	}

	/** Stop the judge's timer and stop listening; waits for a judge run in progress. */
	async close(): Promise<void> {
		if (this.timer !== undefined) clearTimeout(this.timer);
		for (const stop of this.stops.splice(0)) stop();
		await this.judging;
	}

	private readonly logError = (error: unknown) =>
		this.options.onLog?.(`feedback: the judge failed: ${error instanceof Error ? error.message : String(error)}`);

	private overBudget(): boolean {
		return this.options.budget?.over === true;
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	private requireHost(): AgentHost {
		if (this.host === undefined) throw new Error("feedback: attach() the host first");
		return this.host;
	}
}

/** The key a turn's feedback is stored under. */
export function refKey(ref: TurnRef): string {
	if ("message" in ref) return `message:${ref.message}`;
	if ("entry" in ref) return `entry:${ref.entry}`;
	return `at:${ref.at}`;
}

function copyRef(ref: TurnRef): TurnRef {
	if ("message" in ref) return { message: ref.message };
	if ("entry" in ref) return { entry: ref.entry };
	return { at: ref.at };
}

/** The turn's place in the sample: the same turn is in or out every time. */
function sampled(rollout: Rollout, share: number): boolean {
	const digest = createHash("sha256")
		.update(`${rollout.gbot.conversation_id}:${rollout.gbot.input_entry_id}`)
		.digest();
	return digest.readUInt32BE(0) / 2 ** 32 < share;
}

function parseClock(text: string): [number, number] | undefined {
	const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
	return match === null ? undefined : [Number(match[1]), Number(match[2])];
}

function yesterday(now: number): string {
	const date = new Date(now);
	return dayOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1, 12).getTime());
}

/**
 * The signals that judge each turn of an export. A turn is judged by the signals on a message it answered, on any of
 * its entries, or at a time from its start to the next turn's.
 */
export function signalsForTurn(
	turns: readonly TurnFeedback[],
	turn: { readonly messageIds: readonly string[]; readonly entryIds: ReadonlySet<number>; from: number; to: number },
): FeedbackSignal[] {
	const signals: FeedbackSignal[] = [];
	for (const item of turns) {
		const ref = item.ref;
		const hit =
			"message" in ref
				? turn.messageIds.includes(ref.message)
				: "entry" in ref
					? turn.entryIds.has(ref.entry)
					: Date.parse(ref.at) >= turn.from && Date.parse(ref.at) < turn.to;
		if (hit) signals.push(...item.signals);
	}
	return signals.sort((a, b) => a.at.localeCompare(b.at));
}
