// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	chooseRuns,
	echoModels,
	type Gbot,
	type GbotConfig,
	missedRuns,
	type RoutineSpec,
	resolveConfig,
	routineInput,
	startGbot,
	transcript,
} from "../src/index.ts";

const agent = defineAgent({ name: "routines", model: { provider: "faux", modelId: "faux-1" } });
const TOKEN = "test-token-0123456789";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A clock the test moves by hand. Timers fire soon and let the scheduler check `now()` again. */
function fakeClock(start: string) {
	let time = Date.parse(start);
	return {
		now: () => time,
		setTimer: (callback: () => void, delayMs: number) => {
			const timer = setTimeout(callback, Math.min(delayMs, 20));
			return () => clearTimeout(timer);
		},
		advance(ms: number) {
			time += ms;
		},
		set(iso: string) {
			time = Date.parse(iso);
		},
	};
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		const value = await read();
		if (done(value)) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("routines", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-routines-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(clock: ReturnType<typeof fakeClock>, routines: RoutineSpec[] = [], models?: Models) {
		const echo = echoModels();
		const config: GbotConfig = {
			agent,
			model: echo.model,
			storage: dir,
			http: { listen: "127.0.0.1:0", token: TOKEN },
			routines,
		};
		gbot = await startGbot(resolveConfig(config, dir), {
			models: models ?? echo.models,
			now: clock.now,
			setTimer: clock.setTimer,
		});
		return gbot;
	}

	async function stop() {
		await gbot?.close();
		gbot = undefined;
	}

	const routineInputs = async () =>
		(await transcript(gbot!.host)).filter((item) => item.role === "user" && item.text.startsWith("Routine"));

	const morning: RoutineSpec = { name: "morning", cron: "0 8 * * *", timezone: "UTC", prompt: "Brief me." };

	it("deduplicates a turn routine when the submission acknowledgement is lost", async () => {
		const clock = fakeClock("2026-01-01T07:59:00Z");
		const specs = [{ name: "daily", everyTurns: 1, prompt: "Summarize." }];
		const first = await start(clock, specs);
		const ids: string[] = [];
		await expect(
			first.routines.countTurn({
				submit: async (draft, context) => {
					ids.push(String(draft.requestId));
					await first.host.root.submit(draft, context);
					throw new Error("lost acknowledgement");
				},
			}),
		).rejects.toThrow("lost acknowledgement");
		await stop();
		const reopened = await start(clock, specs);
		await reopened.routines.countTurn({
			submit: async (draft, context) => {
				ids.push(String(draft.requestId));
				return reopened.host.root.submit(draft, context);
			},
		});
		expect(ids).toEqual(["routine-turns:daily:1", "routine-turns:daily:1"]);
		await until(routineInputs, (items) => items.length > 0, "recovered input");
		expect(await routineInputs()).toHaveLength(1);
	});

	it("routes timed and turn-count inputs independently of owner messages", async () => {
		const clock = fakeClock("2026-01-01T07:59:00Z");
		const ids = ["chat", "clock", "counter"];
		const faux = fauxProvider({ provider: "faux", models: ids.map((id) => ({ id })) });
		const calls: string[] = [];
		faux.setResponses(
			ids.concat("chat", "chat").map(() => (_ctx, opts, _state, model) => {
				calls.push(model.id);
				return fauxAssistantMessage(String(opts?.maxRetries));
			}),
		);
		const models = createModels();
		models.setProvider(faux.provider);
		gbot = await startGbot(
			resolveConfig({
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				routines: [morning, { name: "review", everyTurns: 2, prompt: "Review." }],
				modelPolicy: {
					catalog: Object.fromEntries(ids.map((modelId) => [modelId, { provider: "faux", modelId }])),
					routes: { primary: { order: ["chat"] } },
					routines: { morning: { order: ["clock"] }, review: { order: ["counter"] } },
				},
			}),
			{ models, now: clock.now, setTimer: clock.setTimer },
		);
		clock.set("2026-01-01T08:00:01Z");
		await until(
			async () => calls,
			(x) => x.length >= 1,
			"timer",
		);
		const ask = async () => gbot!.router.wait(gbot!.router.accept({ channel: "http", text: 'Routine "review"' }));
		await ask();
		await ask();
		await until(
			async () => calls,
			(x) => x.length >= 4,
			"counter",
		);
		await ask();
		expect(calls).toEqual(["clock", "chat", "chat", "counter", "chat"]);
		expect(gbot.host.agent.model.modelId).toBe("chat");
	});

	it("runs a config routine when it is due, as a background input", async () => {
		const clock = fakeClock("2026-01-01T07:59:00Z");
		await start(clock, [morning]);
		expect(await gbot!.routines.list()).toMatchObject([
			{ name: "morning", source: "config", next: "2026-01-01T08:00:00.000Z" },
		]);
		const answers: unknown[] = [];
		gbot!.router.subscribe((event) => answers.push(event));
		clock.set("2026-01-01T08:00:01Z");
		const [input] = await until(routineInputs, (items) => items.length === 1, "the routine's run");
		expect(input!.text).toContain('Routine "morning" (scheduled for 2026-01-01 08:00 UTC)');
		expect(input!.text).toContain("Brief me.");
		await until(
			async () => transcript(gbot!.host),
			(items) => items.some((item) => item.role === "assistant"),
			"the answer",
		);
		// Nobody was waiting for it, so the clients heard nothing.
		expect(answers).toEqual([]);
		expect((await gbot!.routines.list())[0]?.next).toBe("2026-01-02T08:00:00.000Z");
	});

	it("after downtime runs only the latest missed run by default", async () => {
		const clock = fakeClock("2026-01-01T07:00:00Z");
		await start(clock, [morning]);
		await stop();
		clock.set("2026-01-04T09:30:00Z"); // missed the 1st, 2nd, 3rd and 4th at 08:00
		await start(clock, [morning]);
		const runs = await until(routineInputs, (items) => items.length >= 1, "the catch-up run");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(await routineInputs()).toHaveLength(1);
		expect(runs[0]!.text).toContain("scheduled for 2026-01-04 08:00 UTC; running 90 min late");
		expect(runs[0]!.text).toContain("3 earlier missed runs were skipped");
		expect((await gbot!.routines.list())[0]?.next).toBe("2026-01-05T08:00:00.000Z");
	});

	it("catchUp skip runs nothing missed, and all runs each missed run", async () => {
		const clock = fakeClock("2026-01-01T07:00:00Z");
		const specs: RoutineSpec[] = [
			{ ...morning, name: "skipper", catchUp: "skip" },
			{ ...morning, name: "everyone", catchUp: "all" },
		];
		await start(clock, specs);
		await stop();
		clock.set("2026-01-03T09:00:00Z");
		await start(clock, specs);
		const runs = await until(routineInputs, (items) => items.length >= 3, "the catch-up runs");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(
			(await routineInputs()).map((item) => /^Routine "([^"]+)" \(scheduled for ([^;)]+)/.exec(item.text)?.slice(1)),
		).toEqual([
			["everyone", "2026-01-01 08:00 UTC"],
			["everyone", "2026-01-02 08:00 UTC"],
			["everyone", "2026-01-03 08:00 UTC"],
		]);
		expect(runs).toHaveLength(3);
		expect((await gbot!.routines.list()).map((routine) => routine.next)).toEqual([
			"2026-01-04T08:00:00.000Z",
			"2026-01-04T08:00:00.000Z",
		]);
	});

	it("keeps config routines in step with the config, and leaves the agent's alone", async () => {
		const clock = fakeClock("2026-01-01T07:00:00Z");
		await start(clock, [morning, { ...morning, name: "evening", cron: "0 20 * * *" }]);
		await gbot!.routines.create({ name: "mine", at: "2026-01-02T12:00:00Z", prompt: "Water the plants." });
		const before = await gbot!.routines.list();
		await stop();
		await start(clock, [{ ...morning, prompt: "Brief me, shorter." }]);
		const after = await gbot!.routines.list();
		expect(after.map((routine) => [routine.name, routine.source, routine.prompt])).toEqual([
			["mine", "agent", "Water the plants."],
			["morning", "config", "Brief me, shorter."],
		]);
		// The changed routine is a new task; the agent's is the same one.
		expect(after.find((r) => r.name === "morning")?.id).not.toBe(before.find((r) => r.name === "morning")?.id);
		expect(after.find((r) => r.name === "mine")?.id).toBe(before.find((r) => r.name === "mine")?.id);
	});

	it("the agent schedules, lists and deletes routines with its schedule tool", async () => {
		const clock = fakeClock("2026-01-01T07:00:00Z");
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("schedule", {
					action: "create",
					name: "stretch",
					at: "2026-01-01T07:30:00Z",
					// No timezone: a one-time routine's times are worded in UTC, whatever the server's zone.
					prompt: "Stretch.",
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxToolCall("schedule", { action: "list" }), { stopReason: "toolUse" }),
			(context) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				return fauxAssistantMessage(
					result?.content.map((block) => (block.type === "text" ? block.text : "")).join("") ?? "",
				);
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		await start(clock, [], models);
		const id = gbot!.router.accept({ channel: "test", text: "Remind me to stretch at 07:30 UTC." });
		const answer = await gbot!.router.wait(id);
		expect(answer).toMatchObject({ status: "done" });
		expect((answer as { text: string }).text).toContain("- stretch: once, next 2026-01-01 07:30 UTC");

		const listed = await fetch(`${gbot!.api.url}/v1/routines`, { headers: { authorization: `Bearer ${TOKEN}` } });
		expect(await listed.json()).toMatchObject({ routines: [{ name: "stretch", source: "agent" }] });
		const deleted = await fetch(`${gbot!.api.url}/v1/routines/stretch`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${TOKEN}` },
		});
		expect(deleted.status).toBe(200);
		expect(await gbot!.routines.list()).toEqual([]);
	});

	it("schedule's in counts from the server's clock, and list tells the time", async () => {
		const clock = fakeClock("2026-01-01T07:00:00Z");
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			// The model knows no time: it gives only how long from now.
			fauxAssistantMessage(
				fauxToolCall("schedule", {
					action: "create",
					name: "logs",
					in: "2m",
					timezone: "UTC",
					prompt: "Check the logs.",
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxToolCall("schedule", { action: "list", timezone: "UTC" }), {
				stopReason: "toolUse",
			}),
			(context) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				return fauxAssistantMessage(
					result?.content.map((block) => (block.type === "text" ? block.text : "")).join("") ?? "",
				);
			},
			fauxAssistantMessage("Checked."),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		await start(clock, [], models);
		const id = gbot!.router.accept({ channel: "test", text: "In 2 minutes remind me to check the logs." });
		const answer = (await gbot!.router.wait(id)) as { text: string };
		expect(answer.text).toContain("It is 2026-01-01 07:00 UTC.");
		expect(answer.text).toContain("- logs: once, next 2026-01-01 07:02 UTC");

		clock.advance(2 * 60_000);
		const runs = await until(routineInputs, (items) => items.length === 1, "the reminder");
		expect(runs[0]?.text).toContain("Check the logs.");
	});

	it("runs a turn routine after every so many answered owner messages, and counts across a restart", async () => {
		const clock = fakeClock("2026-01-01T09:00:00Z");
		const review: RoutineSpec = { name: "review", everyTurns: 2, prompt: "Review the last two turns." };
		await start(clock, [morning, review]);
		const turns = async () => (await gbot!.routines.list()).find((routine) => routine.name === "review");
		expect(await turns()).toMatchObject({ source: "config", everyTurns: 2, turnsLeft: 2 });
		expect((await turns())?.id).toBeUndefined();
		const ask = async (text: string) => gbot!.router.wait(gbot!.router.accept({ channel: "http", text }));
		await ask("one");
		await until(turns, (routine) => routine?.turnsLeft === 1, "one turn counted");
		await stop();
		await start(clock, [morning, review]);
		expect((await turns())?.turnsLeft).toBe(1);
		await ask("two");
		const [input] = await until(routineInputs, (items) => items.length === 1, "the turn routine's run");
		expect(input!.text).toContain('Routine "review" (after 2 messages from the owner)');
		expect(input!.text).toContain("Review the last two turns.");
		await until(turns, (routine) => routine?.turnsLeft === 2, "the count started again");
		// The routine's own run is not a turn of the owner's.
		await until(
			async () => transcript(gbot!.host),
			(items) => items.filter((item) => item.role === "assistant").length === 3,
			"the routine's answer",
		);
		expect((await turns())?.turnsLeft).toBe(2);
		expect(await gbot!.routines.delete("review")).toBe(true);
		expect(await turns()).toBeUndefined();
	});

	it("checks specs and picks catch-up runs", () => {
		expect(() => routineInput({ name: "Bad Name", cron: "* * * * *", prompt: "x" }, "agent")).toThrow(/routine name/);
		expect(() => routineInput({ name: "both", cron: "* * * * *", at: 1, prompt: "x" }, "agent")).toThrow(
			/one of cron/,
		);
		expect(() => routineInput({ name: "turns", everyTurns: 3, prompt: "x" }, "agent")).toThrow(
			/come from the config/,
		);
		expect(() => routineInput({ name: "turns", everyTurns: 0, prompt: "x" }, "config")).toThrow(/whole number/);
		expect(routineInput({ name: "turns", everyTurns: 3, prompt: "x" }, "config")).toMatchObject({ everyTurns: 3 });
		expect(() =>
			routineInput({ name: "tz", cron: "* * * * *", timezone: "Mars/Base", prompt: "x" }, "agent"),
		).toThrow(/time zone/);
		expect(() => routineInput({ name: "cron", cron: "every day", prompt: "x" }, "agent")).toThrow(/bad cron/);
		const input = routineInput({ name: "rome", cron: "0 8 * * *", timezone: "Europe/Rome", prompt: "x" }, "agent");
		// 08:00 in Rome is 07:00 UTC in winter.
		expect(missedRuns(input, Date.parse("2026-01-01T07:00:00Z"), Date.parse("2026-01-03T07:30:00Z"))).toEqual([
			Date.parse("2026-01-01T07:00:00Z"),
			Date.parse("2026-01-02T07:00:00Z"),
			Date.parse("2026-01-03T07:00:00Z"),
		]);
		const due = [0, DAY, 2 * DAY];
		expect(chooseRuns("latest", due, 2 * DAY + HOUR)).toEqual([2 * DAY]);
		expect(chooseRuns("skip", due, 2 * DAY + HOUR)).toEqual([]);
		expect(chooseRuns("skip", due, 2 * DAY + 1_000)).toEqual([2 * DAY]);
		expect(chooseRuns("all", due, 2 * DAY + HOUR)).toEqual(due);
	});
});
