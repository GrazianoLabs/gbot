// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Routines: prompts the agent runs on a cron schedule, once at a set time, or after every so many of the owner's
// messages. A timed routine is a durable pi-durable task that sleeps until its next run, so it survives restarts and
// needs no process while it waits; a turn routine counts answered messages in a stored document. See "Routines" in
// docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	type Extension,
	type Harness,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { Cron } from "croner";
import { Type } from "typebox";
import type { RouterEvent } from "./router.ts";
import { overBudget, UsageDoc } from "./usage.ts";

/** What to do with runs that were due while the server was down. */
export type CatchUp = "latest" | "skip" | "all";

/** A routine as a config or the `schedule` tool gives it. */
export interface RoutineSpec {
	/** Lowercase letters, digits and dashes; unique among the agent's routines. */
	readonly name: string;
	/** What the agent is asked each time the routine runs. */
	readonly prompt: string;
	/** A cron expression: 5 fields (minute hour day month weekday), or 6 with seconds first. Give this or `at`. */
	readonly cron?: string;
	/** One run at this time: an ISO 8601 string with an offset, or milliseconds since the epoch. Give this or `cron`. */
	readonly at?: string | number;
	/**
	 * Run after every this many of the owner's messages the agent answered, instead of on a clock: a review every 10
	 * turns, say. Config routines only. Messages that come in a batch count once; routine runs do not count.
	 */
	readonly everyTurns?: number;
	/** IANA time zone the cron expression is read in, such as `Europe/Rome`. Default: the server's time zone. */
	readonly timezone?: string;
	/**
	 * Runs missed while the server was down. `latest` (default): run the most recent one, once, and skip the older
	 * ones. `skip`: run none of them. `all`: run each, oldest first, at most 50.
	 */
	readonly catchUp?: CatchUp;
}

/** A routine as stored: the task's input. */
export interface RoutineInput {
	readonly name: string;
	readonly prompt: string;
	readonly cron?: string;
	readonly at?: number;
	readonly everyTurns?: number;
	readonly timezone: string;
	readonly catchUp: CatchUp;
	/** `config`: from the config file, which owns it. `agent`: made with the `schedule` tool. */
	readonly source: "config" | "agent";
}

/** A live routine, as `list()` and `GET /v1/routines` show it. */
export interface RoutineInfo extends RoutineInput {
	/** The routine's task; absent for a turn routine, which has none. */
	readonly id?: TaskId;
	/** The next run, as an ISO string; absent while it is running, and for a turn routine. */
	readonly next?: string;
	/** A turn routine: answered messages to go before its next run. */
	readonly turnsLeft?: number;
}

type Checkpoint = { phase: "plan" } | { phase: "fire"; due: number };

/** A run this late (ms) counts as missed for `catchUp: "skip"`. Timer jitter and a busy process stay under it. */
const GRACE_MS = 60_000;
const MAX_CATCH_UP = 50;
const NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** The durable task behind every routine. */
export const RoutineTask = defineTask<RoutineInput, Checkpoint, null>({
	name: "gbot.routine",
	version: 1,
	initial: () => ({ phase: "plan" }),
	phases: {
		plan: async (task, runtime, context) => {
			const next = nextRun(task.input, runtime.now() - 1);
			if (next === undefined) return finish(runtime, context);
			await runtime.sleepUntil(next, { phase: "fire", due: next }, context);
		},
		// Reruns from the top after a crash; each run's request ID makes its submission happen once.
		fire: async (task, runtime, context) => {
			const checkpoint = task.state.checkpoint as Extract<Checkpoint, { phase: "fire" }>;
			const now = runtime.now();
			const due = missedRuns(task.input, checkpoint.due, now);
			// Over the agent's daily budget, the runs due now are skipped; the next one is planned as usual.
			const over = overBudget(await runtime.snapshot(UsageDoc, context), now);
			const runs = over ? [] : chooseRuns(task.input.catchUp, due, now);
			context.telemetry.setAttributes({ "gbot.routine": task.input.name, "gbot.routine.runs": runs.length });
			context.telemetry.metrics
				?.counter("gbot.routine.runs", { description: "Routine runs, and runs skipped over the budget" })
				.add(over ? due.length : runs.length, { outcome: over ? "skipped_budget" : "run" });
			const conversation = await runtime.conversation(task.conversationId, context);
			if (conversation === undefined) throw new Error("the routine's conversation is gone");
			for (const at of runs) {
				const skipped = runs.length === 1 ? due.length - 1 : 0;
				await conversation.submit(
					{
						type: "input",
						content: routinePrompt(task.input, at, now, skipped),
						requestId: `routine:${task.id}:${at}`,
						whenBusy: "followUp",
						entry: {
							kind: "gbot.routine",
							data: { name: task.input.name, source: task.input.source, at: new Date(at).toISOString() },
						},
					},
					context,
				);
			}
			const next = nextRun(task.input, now);
			if (next === undefined) return finish(runtime, context);
			await runtime.sleepUntil(next, { phase: "fire", due: next }, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** How many answered messages each turn routine has counted since its last run, and its runs so far. */
const TurnsDoc = defineDoc<{ routines: { [name: string]: { count: number; runs: number } } }>({
	kind: "gbot.routines.turns",
	version: 1,
	scope: "session",
	initial: () => ({ routines: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

function finish(
	runtime: {
		commit: (
			change: () => { status: "terminal"; outcome: { status: "completed"; result: null } },
			context: Context,
		) => Promise<void>;
	},
	context: Context,
): Promise<void> {
	return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
}

/** Check a spec and turn it into the stored input. Throws a message the agent or the config's author can act on. */
export function routineInput(spec: RoutineSpec, source: RoutineInput["source"]): RoutineInput {
	if (!NAME.test(spec.name ?? "")) {
		throw new Error(
			`routine name ${JSON.stringify(spec.name)}: use lowercase letters, digits and dashes, starting with a letter`,
		);
	}
	if (typeof spec.prompt !== "string" || spec.prompt.trim() === "")
		throw new Error(`routine ${spec.name}: give a prompt`);
	if ([spec.cron, spec.at, spec.everyTurns].filter((value) => value !== undefined).length !== 1) {
		throw new Error(
			`routine ${spec.name}: give one of cron (repeating), at (once) or everyTurns (after messages), not several or none`,
		);
	}
	if (spec.everyTurns !== undefined) {
		if (!Number.isInteger(spec.everyTurns) || spec.everyTurns < 1 || spec.everyTurns > 10_000) {
			throw new Error(`routine ${spec.name}: everyTurns is a whole number from 1 to 10000`);
		}
		if (source !== "config") throw new Error(`routine ${spec.name}: everyTurns routines come from the config file`);
	}
	// A one-time `at` carries its own offset, so its zone only words the time: UTC unless one is given. A cron needs the
	// zone it means, the server's by default.
	const timezone = spec.timezone ?? (spec.at !== undefined ? "UTC" : localZone());
	try {
		new Intl.DateTimeFormat("en", { timeZone: timezone });
	} catch {
		throw new Error(
			`routine ${spec.name}: unknown time zone ${JSON.stringify(timezone)}; use an IANA name such as Europe/Rome`,
		);
	}
	const catchUp = spec.catchUp ?? "latest";
	if (!["latest", "skip", "all"].includes(catchUp))
		throw new Error(`routine ${spec.name}: catchUp is latest, skip or all`);
	let at: number | undefined;
	if (spec.at !== undefined) {
		at = typeof spec.at === "number" ? spec.at : Date.parse(spec.at);
		if (!Number.isFinite(at)) throw new Error(`routine ${spec.name}: at ${JSON.stringify(spec.at)} is not a time`);
	}
	if (spec.cron !== undefined) {
		try {
			new Cron(spec.cron, { timezone, paused: true });
		} catch (error) {
			throw new Error(`routine ${spec.name}: bad cron ${JSON.stringify(spec.cron)}: ${(error as Error).message}`);
		}
	}
	const input: RoutineInput = { name: spec.name, prompt: spec.prompt, timezone, catchUp, source };
	if (spec.everyTurns !== undefined) return { ...input, everyTurns: spec.everyTurns };
	return spec.cron !== undefined ? { ...input, cron: spec.cron } : { ...input, at };
}

/** The first run strictly after `after`, or `undefined` when there is none. */
export function nextRun(input: RoutineInput, after: number): number | undefined {
	if (input.everyTurns !== undefined) return undefined;
	if (input.at !== undefined) return input.at > after ? input.at : undefined;
	const next = new Cron(input.cron ?? "", { timezone: input.timezone, paused: true }).nextRun(new Date(after));
	return next === null ? undefined : next.getTime();
}

/** Every run from `due` up to `now`, oldest first, keeping the newest `MAX_CATCH_UP + 1`. */
export function missedRuns(input: RoutineInput, due: number, now: number): number[] {
	const runs = [due];
	if (input.cron === undefined) return runs;
	const cron = new Cron(input.cron, { timezone: input.timezone, paused: true });
	for (let at = cron.nextRun(new Date(due)); at !== null && at.getTime() <= now; at = cron.nextRun(at)) {
		runs.push(at.getTime());
		if (runs.length > MAX_CATCH_UP + 1) runs.shift();
	}
	return runs;
}

/** Which of the due runs to make, under a catch-up policy. */
export function chooseRuns(catchUp: CatchUp, due: readonly number[], now: number): number[] {
	if (catchUp === "all") return due.slice(-MAX_CATCH_UP);
	const latest = due.at(-1);
	if (latest === undefined) return [];
	if (catchUp === "skip") return now - latest <= GRACE_MS ? [latest] : [];
	return [latest];
}

function routinePrompt(input: RoutineInput, at: number, now: number, skipped: number): string {
	const when = formatTime(at, input.timezone);
	const lateMinutes = Math.round((now - at) / 60_000);
	const notes = [
		`scheduled for ${when}`,
		...(now - at > GRACE_MS ? [`running ${lateMinutes} min late because the server was down`] : []),
		...(skipped > 0 ? [`${skipped} earlier missed run${skipped === 1 ? " was" : "s were"} skipped`] : []),
	];
	return (
		`Routine "${input.name}" (${notes.join("; ")}). Nobody is waiting for your answer: if the user should hear ` +
		`about this, use send_to_user.\n\n${input.prompt}`
	);
}

function formatTime(at: number, timezone: string): string {
	return `${new Intl.DateTimeFormat("sv-SE", {
		timeZone: timezone,
		dateStyle: "short",
		timeStyle: "short",
	}).format(at)} ${timezone}`;
}

/** The live routines, from inside a commit. */
export async function liveRoutines(tx: Tx): Promise<TimedRoutine[]> {
	const routines: TimedRoutine[] = [];
	let cursor: Parameters<Tx["scanTasks"]>[2];
	do {
		const page = await tx.scanTasks({ kind: RoutineTask.definition.name }, 100, cursor);
		for (const record of page.items) {
			const info = routineInfo(record);
			if (info !== undefined) routines.push(info);
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return routines;
}

type ScannedTask = Awaited<ReturnType<Tx["scanTasks"]>>["items"][number];

/** A routine that runs on a clock, with the task behind it. */
type TimedRoutine = RoutineInfo & { readonly id: TaskId };

function routineInfo(record: ScannedTask): TimedRoutine | undefined {
	const state = record.state;
	if (state.status === "terminal" || state.status === "completing" || record.abortRequested) return undefined;
	const input = record.input as unknown as RoutineInput;
	const checkpoint = (state as unknown as { checkpoint?: Checkpoint }).checkpoint;
	const next = checkpoint?.phase === "fire" ? checkpoint.due : undefined;
	return { ...input, id: record.id, ...(next !== undefined ? { next: new Date(next).toISOString() } : {}) };
}

/**
 * The agent's routines: the `schedule` tool (in `routines.extension`, which also carries the routine task), and the
 * calls the server makes. Make one, pass its extension to the agent, then `attach()` the open host.
 */
export class Routines {
	readonly extension: Extension;
	private harness?: Harness;
	private conversation?: { commit: Harness["commit"] };
	private readonly now: () => number;
	/** The config's turn routines, by name. They are not tasks: `countTurn()` runs them. */
	private turns = new Map<string, RoutineInput>();
	/** Counting is one commit after another, in the order the answers came. */
	private counting: Promise<void> = Promise.resolve();

	/** `now` is the harness's clock, such as an eval world's, for the next run that `create()` reports. */
	constructor(options: { readonly now?: (() => number) | undefined } = {}) {
		this.now = options.now ?? Date.now;
		this.extension = defineExtension({
			name: "gbot.routines",
			tasks: [RoutineTask],
			tools: [
				defineTool({
					name: "schedule",
					description:
						"Create, list or delete your routines: prompts you are given on a schedule, such as a morning " +
						"briefing (cron) or a one-time reminder (at, or in for a time from now). Each run reaches you as a message from the routine; " +
						"tell the user what matters with send_to_user. list also tells the current time.",
					parameters: Type.Object({
						action: Type.Union([Type.Literal("create"), Type.Literal("list"), Type.Literal("delete")]),
						name: Type.Optional(Type.String({ description: "Lowercase letters, digits and dashes." })),
						prompt: Type.Optional(Type.String({ description: "What you will be asked at each run." })),
						cron: Type.Optional(
							Type.String({ description: "5-field cron, such as `0 8 * * 1-5` for 08:00 on weekdays." }),
						),
						at: Type.Optional(Type.String({ description: "One run at this ISO 8601 time, with its offset." })),
						in: Type.Optional(
							Type.String({ description: "One run this long from now, such as 2m, 90m, 2h or 3d." }),
						),
						timezone: Type.Optional(
							Type.String({ description: "IANA time zone for cron, such as Europe/Rome." }),
						),
						catchUp: Type.Optional(
							Type.Union([Type.Literal("latest"), Type.Literal("skip"), Type.Literal("all")], {
								description: "Runs missed while the server was down: latest (default), skip or all.",
							}),
						),
					}),
					execute: async (args, api, context) => {
						const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
						const live = await api.commit((tx) => liveRoutines(tx), context);
						if (args.action === "list") {
							// The model has no clock: this is where it learns the time, for an `at` it has to work out.
							const now = `It is ${formatTime(api.now(), args.timezone ?? localZone())}.`;
							return text(`${now}\n${live.length === 0 ? "No routines." : live.map(describe).join("\n")}`);
						}
						if (args.name === undefined) throw new Error("give the routine's name");
						const existing = live.find((routine) => routine.name === args.name);
						if (args.action === "delete") {
							if (existing === undefined) throw new Error(`no routine named ${args.name}; list them first`);
							if (existing.source === "config") {
								throw new Error(
									`${args.name} comes from the server's config file; ask the user to remove it there`,
								);
							}
							await this.attached().abortTask(existing.id, context);
							return text(`Deleted ${args.name}.`);
						}
						if (existing !== undefined)
							throw new Error(`a routine named ${args.name} exists; delete it first or pick another name`);
						if (args.in !== undefined && args.at !== undefined) throw new Error("give at or in, not both");
						// `in` is worked out here, on the server's clock, so a relative reminder needs no time from the model.
						const at = args.in === undefined ? args.at : new Date(api.now() + duration(args.in)).toISOString();
						const input = routineInput(
							{
								name: args.name,
								prompt: args.prompt ?? "",
								cron: args.cron,
								at,
								timezone: args.timezone ?? (args.in === undefined ? undefined : localZone()),
								catchUp: args.catchUp,
							},
							"agent",
						);
						if (input.at !== undefined && input.at <= api.now()) throw new Error(`${args.at} is in the past`);
						await api.createTask(
							RoutineTask,
							input,
							{ ownership: { kind: "conversation" }, background: true },
							context,
						);
						const next = nextRun(input, api.now());
						return text(
							`Created ${input.name}; first run ${next === undefined ? "never" : formatTime(next, input.timezone)}.`,
						);
					},
				}),
			],
		});
	}

	/** Bind to the open host's Harness and root conversation. */
	attach(harness: Harness, root: { commit: Harness["commit"] }): void {
		this.harness = harness;
		this.conversation = root;
	}

	/** The live routines. */
	async list(context: Context = BACKGROUND_CONTEXT): Promise<RoutineInfo[]> {
		const timed = await this.root().commit((tx) => liveRoutines(tx), context);
		if (this.turns.size === 0) return timed;
		const counts = (await this.attached().snapshot(TurnsDoc, context))?.routines ?? {};
		const turns = [...this.turns.values()].map((input) => ({
			...input,
			turnsLeft: (input.everyTurns ?? 1) - (counts[input.name]?.count ?? 0),
		}));
		return [...timed, ...turns];
	}

	/** Create a routine. Throws if one of that name exists. */
	async create(
		spec: RoutineSpec,
		source: RoutineInput["source"] = "agent",
		context = BACKGROUND_CONTEXT,
	): Promise<RoutineInfo> {
		const input = routineInput(spec, source);
		const id = await this.root().commit(async (tx) => {
			if ((await liveRoutines(tx)).some((routine) => routine.name === input.name)) {
				throw new Error(`a routine named ${input.name} exists`);
			}
			return tx.createTask(RoutineTask, input, { ownership: { kind: "conversation" }, background: true });
		}, context);
		const next = nextRun(input, this.now());
		return { ...input, id, ...(next !== undefined ? { next: new Date(next).toISOString() } : {}) };
	}

	/** Delete a routine by name. Returns false when there is none. */
	async delete(name: string, context: Context = BACKGROUND_CONTEXT): Promise<boolean> {
		// A turn routine comes from the config: deleting it stops it until the server starts again.
		if (this.turns.delete(name)) return true;
		const routine = (await this.root().commit((tx) => liveRoutines(tx), context)).find(
			(candidate) => candidate.name === name,
		);
		if (routine === undefined) return false;
		await this.attached().abortTask(routine.id, context);
		return true;
	}

	/**
	 * Make the config's routines the live `config` routines: create the new ones, replace the changed ones, and delete
	 * the ones the config no longer has. The agent's own routines are left alone, unless a config routine takes a name.
	 */
	async sync(specs: readonly RoutineSpec[], context: Context = BACKGROUND_CONTEXT): Promise<void> {
		const all = new Map(specs.map((spec) => [spec.name, routineInput(spec, "config")]));
		if (all.size !== specs.length) throw new Error("two routines in the config have the same name");
		this.turns = new Map([...all].filter(([, input]) => input.everyTurns !== undefined));
		const wanted = new Map([...all].filter(([, input]) => input.everyTurns === undefined));
		for (const routine of await this.root().commit((tx) => liveRoutines(tx), context)) {
			const want = wanted.get(routine.name);
			if (want !== undefined && sameRoutine(routine, want)) wanted.delete(routine.name);
			else if (want !== undefined || routine.source === "config" || this.turns.has(routine.name))
				await this.attached().abortTask(routine.id, context);
		}
		for (const input of wanted.values()) await this.create(input, "config", context);
	}

	/**
	 * Run the turn routines from the router's answers: each answer to the owner's messages (`isOwner` says which, by
	 * the event's `user`) counts one turn. Returns the function that stops watching.
	 */
	watch(
		router: { subscribe(listener: (event: RouterEvent) => void): () => void },
		root: Pick<Conversation, "submit">,
		isOwner: (user: string | undefined) => boolean = (user) => user === undefined,
		onLog?: (line: string) => void,
	): () => void {
		return router.subscribe((event) => {
			if (event.type !== "answer" || event.status !== "done" || !isOwner(event.user) || this.turns.size === 0)
				return;
			this.counting = this.counting
				.then(() => this.countTurn(root))
				.catch((error: unknown) => onLog?.(`turn routines: ${(error as Error).message}`));
		});
	}

	/** Count one answered turn; a turn routine whose count is reached runs now, as a background input. */
	async countTurn(root: Pick<Conversation, "submit">, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		if (this.turns.size === 0) return;
		const harness = this.attached();
		const counts = (await harness.snapshot(TurnsDoc, context))?.routines ?? {};
		const due = [...this.turns.values()].filter(
			(input) => (counts[input.name]?.count ?? 0) + 1 >= (input.everyTurns ?? 1),
		);
		// Over the agent's daily budget a due run is skipped, and the count starts again.
		const over = overBudget(await harness.snapshot(UsageDoc, context), this.now());
		// Submit before the count is stored: the run's request ID repeats after a crash, so it is submitted once.
		for (const input of over ? [] : due) {
			const run = (counts[input.name]?.runs ?? 0) + 1;
			await root.submit(
				{
					type: "input",
					content:
						`Routine "${input.name}" (after ${input.everyTurns} ${input.everyTurns === 1 ? "message" : "messages"} ` +
						"from the owner). Nobody is waiting for your answer: if the user should hear about this, use " +
						`send_to_user.\n\n${input.prompt}`,
					requestId: `routine-turns:${input.name}:${run}`,
					whenBusy: "followUp",
					entry: { kind: "gbot.routine", data: { name: input.name, source: input.source, run } },
				},
				context,
			);
		}
		await this.root().commit(async (tx) => {
			const doc = await tx.doc(TurnsDoc);
			for (const input of this.turns.values()) {
				doc.routines[input.name] ??= { count: 0, runs: 0 };
				// Read it back: the document hands out its own copy of what was assigned.
				const entry = doc.routines[input.name] as { count: number; runs: number };
				if (due.includes(input)) {
					entry.count = 0;
					if (!over) entry.runs++;
				} else entry.count++;
			}
		}, context);
	}

	private attached(): Harness {
		if (this.harness === undefined) throw new Error("routines are not attached to a running agent yet");
		return this.harness;
	}

	private root(): { commit: Harness["commit"] } {
		if (this.conversation === undefined) throw new Error("routines are not attached to a running agent yet");
		return this.conversation;
	}
}

function sameRoutine(a: RoutineInput, b: RoutineInput): boolean {
	return (
		a.source === b.source &&
		a.prompt === b.prompt &&
		a.cron === b.cron &&
		a.at === b.at &&
		a.everyTurns === b.everyTurns &&
		a.timezone === b.timezone &&
		a.catchUp === b.catchUp
	);
}

/** Parse `90m`, `2h`, `3d`, `45s`, `500ms` or a number of ms. */
export function duration(value: string | number): number {
	if (typeof value === "number") {
		if (!(value >= 0)) throw new TypeError(`not a duration: ${value}`);
		return value;
	}
	const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(value.trim());
	if (match === null) throw new TypeError(`not a duration: ${JSON.stringify(value)} (use 90m, 2h, 3d...)`);
	const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "ms" | "s" | "m" | "h" | "d"];
	return Number(match[1]) * unit;
}

/** The server's time zone. */
function localZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function describe(routine: RoutineInfo): string {
	const when =
		routine.everyTurns !== undefined
			? `every ${routine.everyTurns} messages (${routine.turnsLeft} to go)`
			: routine.cron !== undefined
				? `cron "${routine.cron}" (${routine.timezone})`
				: "once";
	const next = routine.next === undefined ? "" : `, next ${formatTime(Date.parse(routine.next), routine.timezone)}`;
	return `- ${routine.name}: ${when}${next}, catch-up ${routine.catchUp}, from ${routine.source}: ${routine.prompt}`;
}
