// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// What each agent spends: tokens and dollars per day and model, kept in the agent's storage, and an optional daily
// budget. Over budget, the agent takes no background work (routines, background messages) until the next day, keeps
// answering its owner, and tells the owner once. See "Telemetry" in docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import type { AgentHost } from "./agent-host.ts";
import type { Delivery, DeliveryTarget } from "./delivery.ts";
import type { GbotTelemetry, Measurement } from "./telemetry.ts";

export interface BudgetOptions {
	/** US dollars a day, at the models' list prices, over every model request the agent makes. */
	readonly dailyUsd: number;
}

/** One day's spending, in the server's time zone. */
export interface DayUsage {
	/** `YYYY-MM-DD`. */
	readonly day: string;
	readonly usd: number;
	readonly requests: number;
	readonly tokens: {
		readonly input: number;
		readonly output: number;
		readonly cacheRead: number;
		readonly cacheWrite: number;
	};
	/** Dollars per model. */
	readonly models: Readonly<Record<string, number>>;
}

type UsageStore = {
	days: Record<string, MutableDay>;
	/** The day the budget was used up, if it was. */
	overOn: string | null;
};

type MutableDay = { usd: number; requests: number; tokens: Record<TokenKind, number>; models: Record<string, number> };
type TokenKind = "input" | "output" | "cacheRead" | "cacheWrite";

const KEEP_DAYS = 92;

export const UsageDoc = defineDoc<UsageStore>({
	kind: "gbot.usage",
	version: 1,
	scope: "session",
	initial: () => ({ days: {}, overOn: null }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 100,
});

/** `YYYY-MM-DD` for `ms` in the server's time zone. */
export function dayOf(ms: number): string {
	const date = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Whether the budget recorded in `store` stops background work on the day of `now`. */
export function overBudget(store: { readonly overOn: string | null } | undefined, now: number): boolean {
	return store?.overOn === dayOf(now);
}

export interface UsageOptions {
	readonly budget?: BudgetOptions;
	/** Tells the owner, once a day, that the budget is used up. */
	readonly delivery?: Delivery;
	readonly onLog?: (line: string) => void;
	readonly now?: () => number;
}

/**
 * One agent's spending, from the `pi.ai.cost` and `pi.ai.tokens` measurements of its model requests. Totals are
 * committed to the agent's storage about once a second, so they survive restarts.
 */
export class Usage {
	private readonly options: UsageOptions;
	private readonly targets: { channel: string; target: DeliveryTarget }[] = [];
	private host?: AgentHost;
	private pending:
		| { at: number; usd: number; requests: number; tokens: Record<TokenKind, number>; models: Record<string, number> }
		| undefined;
	private timer: NodeJS.Timeout | undefined;
	private stopListening: (() => void) | undefined;
	private writing: Promise<void> = Promise.resolve();
	/** Today's committed and pending dollars, for the budget check without a read. */
	private today: { day: string; usd: number } = { day: "", usd: 0 };
	private overOn: string | null = null;

	constructor(options: UsageOptions = {}) {
		const dailyUsd = options.budget?.dailyUsd;
		if (dailyUsd !== undefined && !(Number.isFinite(dailyUsd) && dailyUsd > 0)) {
			throw new TypeError("budget.dailyUsd must be a positive number of dollars");
		}
		this.options = options;
	}

	/** Tell the owner at `target` on `channel` when the budget is used up, such as their Telegram chat. */
	notifyOn(channel: string, target: DeliveryTarget): void {
		this.targets.push({ channel, target });
	}

	/** Bind to the open host and listen to the agent's measurements. */
	async attach(host: AgentHost, telemetry: GbotTelemetry, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		this.host = host;
		const store = await host.harness.snapshot(UsageDoc, context);
		const day = dayOf(this.now());
		this.today = { day, usd: store?.days[day]?.usd ?? 0 };
		this.overOn = store?.overOn ?? null;
		const name = host.agent.name;
		this.stopListening = telemetry.onMeasure((measurement) => {
			if (measurement.attributes["gbot.agent"] === name) this.add(measurement);
		});
	}

	/** The budget is used up today: background work waits for tomorrow. */
	get over(): boolean {
		return this.overOn === dayOf(this.now());
	}

	/** Spending per day, newest first, for the last `days` days (default 7), today included. */
	async days(days = 7, context: Context = BACKGROUND_CONTEXT): Promise<DayUsage[]> {
		await this.flush();
		const store = await this.requireHost().harness.snapshot(UsageDoc, context);
		const result: DayUsage[] = [];
		const now = new Date(this.now());
		for (let i = 0; i < days; i++) {
			const day = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12).getTime());
			const usage = store?.days[day];
			result.push({
				day,
				usd: round(usage?.usd ?? 0),
				requests: usage?.requests ?? 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...usage?.tokens },
				models: Object.fromEntries(Object.entries(usage?.models ?? {}).map(([model, usd]) => [model, round(usd)])),
			});
		}
		return result;
	}

	/** What the API shows: the budget, whether it is used up, and the days. */
	async report(days = 7, context: Context = BACKGROUND_CONTEXT) {
		return {
			budget: this.options.budget === undefined ? null : { dailyUsd: this.options.budget.dailyUsd, over: this.over },
			days: await this.days(days, context),
		};
	}

	/** Commit what is pending now. */
	async flush(): Promise<void> {
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = undefined;
		const pending = this.pending;
		this.pending = undefined;
		if (pending !== undefined && this.host !== undefined) {
			const host = this.host;
			const write = async () => {
				const crossed = await host.root.commit(async (tx) => {
					const store = await tx.doc(UsageDoc);
					const day = dayOf(pending.at);
					// Build the day and assign it once: the doc records assignments, not edits to a local reference.
					const before = store.days[day];
					const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...before?.tokens };
					for (const [kind, count] of Object.entries(pending.tokens)) tokens[kind as TokenKind] += count;
					const models: Record<string, number> = { ...before?.models };
					for (const [model, usd] of Object.entries(pending.models)) models[model] = (models[model] ?? 0) + usd;
					const usage: MutableDay = {
						usd: (before?.usd ?? 0) + pending.usd,
						requests: (before?.requests ?? 0) + pending.requests,
						tokens,
						models,
					};
					store.days[day] = usage;
					for (const old of Object.keys(store.days).sort().slice(0, -KEEP_DAYS)) delete store.days[old];
					const budget = this.options.budget;
					if (budget === undefined || store.overOn === day || usage.usd < budget.dailyUsd) return false;
					store.overOn = day;
					for (const { channel, target } of this.targets) {
						await this.options.delivery?.create(tx, {
							channel,
							target: { ...target, subject: `${host.agent.name} used its daily budget` },
							text:
								`${host.agent.name} has spent $${usage.usd.toFixed(2)} today, which reaches its daily budget of ` +
								`$${budget.dailyUsd.toFixed(2)}. Until tomorrow it skips routines and background work; your own ` +
								"messages still get answers.",
						});
					}
					return true;
				}, BACKGROUND_CONTEXT);
				if (crossed) {
					this.overOn = dayOf(pending.at);
					this.options.onLog?.(`budget: the daily budget of $${this.options.budget?.dailyUsd} is used up`);
				}
			};
			this.writing = this.writing.then(write, write);
		}
		await this.writing;
	}

	/** Commit what is pending and stop listening. */
	async close(): Promise<void> {
		this.stopListening?.();
		await this.flush().catch(() => {});
	}

	/** Add a request made outside the agent's turns, such as the online judge's, to today's spending. */
	charge(usd: number, model: string): void {
		this.add({ name: "pi.ai.cost", value: usd, attributes: { model } });
	}

	private add(measurement: Measurement): void {
		const at = this.now();
		if (this.pending !== undefined && dayOf(this.pending.at) !== dayOf(at)) void this.flush();
		this.pending ??= {
			at,
			usd: 0,
			requests: 0,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			models: {},
		};
		const pending = this.pending;
		const model = String(measurement.attributes.model ?? "unknown");
		if (measurement.name === "pi.ai.cost") {
			pending.usd += measurement.value;
			pending.requests += 1;
			pending.models[model] = (pending.models[model] ?? 0) + measurement.value;
			const day = dayOf(at);
			this.today =
				this.today.day === day ? { day, usd: this.today.usd + measurement.value } : { day, usd: measurement.value };
			// The budget stops background work at once, before the commit says so.
			const budget = this.options.budget;
			if (budget !== undefined && this.today.usd >= budget.dailyUsd) this.overOn = day;
		} else if (measurement.name === "pi.ai.tokens") {
			const kind = TOKEN_KINDS[String(measurement.attributes.kind)];
			if (kind !== undefined) pending.tokens[kind] += measurement.value;
		} else {
			return;
		}
		this.timer ??= setTimeout(() => void this.flush().catch(() => {}), 1_000);
		this.timer.unref?.();
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	private requireHost(): AgentHost {
		if (this.host === undefined) throw new Error("usage is not attached to an agent yet");
		return this.host;
	}
}

const TOKEN_KINDS: Record<string, TokenKind> = {
	input: "input",
	output: "output",
	cache_read: "cacheRead",
	cache_write: "cacheWrite",
};

function round(usd: number): number {
	return Math.round(usd * 1_000_000) / 1_000_000;
}
