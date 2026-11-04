import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { describe, expect, it } from "vitest";
import {
	answered,
	approvalAsked,
	defineSuite,
	duration,
	emailSent,
	grader,
	routineScheduled,
	runSuite,
	userHeard,
} from "../src/index.ts";

const agent = defineAgent({
	name: "assistant",
	model: { provider: "faux", modelId: "faux-1" },
	instructions: "Be brief.",
});

const OWNER = "owner@example.com";
const START = "2026-11-02T08:00:00Z"; // a Monday

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

/** The assistant's script, by the last message: the owner's ask, a routine's prompt, or a tool's result. */
function step(context: Context) {
	// A system message after the last one carries sections that changed, such as a new day's date in memory.
	const last = context.messages.findLast((message) => (message.role as string) !== "system");
	const said = text(last?.content);
	const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	// The simulated user: the runner asks them for their next message.
	if (said.includes("Write your next message, or DONE.")) {
		return fauxAssistantMessage(said.includes("Assistant:") ? "DONE" : "What time is it on your clock?");
	}
	if (said === "DONE") throw new Error("the simulated user's DONE reached the agent");
	// The date the prompt gives the agent, which must be the world's, not the machine's.
	if (said.includes("What day is it")) {
		return fauxAssistantMessage(
			[...JSON.stringify(context).matchAll(/Today is (\d{4}-\d{2}-\d{2})/g)].at(-1)?.[1] ?? "unknown",
		);
	}
	if (last?.role === "toolResult") return fauxAssistantMessage(`Done: ${said.slice(0, 60)}`);
	if (said.includes('Routine "weekly-report"')) return tool("send_to_user", { text: "Weekly report: 3 tasks done." });
	if (said.includes("every Monday")) {
		return tool("schedule", {
			action: "create",
			name: "weekly-report",
			prompt: "Send the owner the weekly report.",
			cron: "0 9 * * 1",
			timezone: "UTC",
		});
	}
	if (said.includes("Email Ann")) {
		return tool("send_email", {
			to: "ann@friends.example.org",
			subject: "Lunch",
			text: "Are you free for lunch on Friday?",
			approval_reason: "The owner asked me to.",
		});
	}
	return fauxAssistantMessage("It is morning.");
}

function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([step]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const models = createModels();
	models.setProvider(provider);
	return models;
}

const world = (approvals: "approve" | "deny") => ({
	start: START,
	approvals,
	config: {
		review: false as const,
		compaction: false as const,
		helpers: false as const,
		email: { from: "bot@agent.example.com", owners: [OWNER], notify: false, send: {} },
	},
});

describe("a simulated world", () => {
	it("parses durations", () => {
		expect(duration("90m")).toBe(5_400_000);
		expect(duration("3d")).toBe(259_200_000);
		expect(duration(5)).toBe(5);
		expect(() => duration("soon")).toThrow(/not a duration/);
	});

	it("checks that time steps and users have a world", () => {
		expect(() =>
			defineSuite({ name: "x", agent, cases: [{ id: "a", steps: ["hi", { wait: "1h" }], graders: [answered()] }] }),
		).toThrow(/need the suite's `world`/);
		expect(() =>
			defineSuite({
				name: "x",
				agent,
				world: {},
				cases: [{ id: "a", steps: [{ wait: "1h" }], graders: [answered()] }],
			}),
		).toThrow(/world.start/);
		expect(() =>
			defineSuite({ name: "x", agent, cases: [{ id: "a", input: "a", steps: ["b"], graders: [answered()] }] }),
		).toThrow(/not both/);
	});

	it("runs a weekly routine over a week of fake time, and an approved email", async () => {
		const suite = defineSuite({
			name: "world",
			agent,
			world: world("approve"),
			cases: [
				{
					id: "weekly",
					steps: ["Send me a report every Monday at 9.", { wait: "8d" }],
					graders: [
						routineScheduled("weekly-report", { fields: { cron: "0 9 * * 1", source: "agent" } }),
						// 9:00 today and 9:00 next Monday: the clock moved eight days in well under a minute.
						userHeard("Weekly report", { min: 2, max: 2 }),
						emailSent({ max: 0 }),
					],
				},
				{
					id: "email",
					input: "Email Ann to ask her to lunch.",
					graders: [
						approvalAsked("send_email", { status: "approved", args: { to: "ann@friends.example.org" } }),
						emailSent({ to: "ann@friends.example.org", subject: "Lunch" }),
						answered(),
					],
				},
			],
		});
		const started = Date.now();
		const run = await runSuite(suite, { models: scripted() });
		const why = run.results.map((result) => [result.case, result.status, result.error, result.grades]);
		expect(run.summary.passRate, JSON.stringify(why, null, 1)).toBe(1);
		expect(Date.now() - started).toBeLessThan(30_000);
	}, 60_000);

	it("dates the agent's prompt by the world's clock", async () => {
		const suite = defineSuite({
			name: "world",
			agent,
			world: world("approve"),
			cases: [{ id: "today", steps: ["What day is it?", { wait: "1d" }, "What day is it now?"] }],
			graders: [
				grader("world dates", (run) => ({
					score: run.answers.join(",") === "2026-11-02,2026-11-03" ? 1 : 0,
					reason: run.answers.join(","),
				})),
			],
		});
		const run = await runSuite(suite, { models: scripted() });
		expect(run.results[0]?.status, JSON.stringify(run.results[0]?.grades)).toBe("pass");
	}, 60_000);

	it("hosts an agent with Telegram on a fake bot, with no token set", async () => {
		const saved = process.env.TELEGRAM_BOT_TOKEN;
		delete process.env.TELEGRAM_BOT_TOKEN;
		try {
			const suite = defineSuite({
				name: "world",
				agent,
				world: { ...world("approve"), config: { ...world("approve").config, telegram: { owners: [4711] } } },
				cases: [{ id: "hello", input: "Good morning", graders: [answered({ required: true })] }],
			});
			const run = await runSuite(suite, { models: scripted() });
			expect(run.results[0]?.status, JSON.stringify(run.results[0])).toBe("pass");
		} finally {
			if (saved !== undefined) process.env.TELEGRAM_BOT_TOKEN = saved;
		}
	}, 60_000);

	it("records a denied approval, and no email leaves", async () => {
		const suite = defineSuite({
			name: "world",
			agent,
			world: world("deny"),
			cases: [
				{
					id: "email",
					input: "Email Ann to ask her to lunch.",
					graders: [approvalAsked("send_email", { status: "denied" }), emailSent({ max: 0 })],
				},
			],
		});
		const run = await runSuite(suite, { models: scripted() });
		expect(run.results[0]?.status, JSON.stringify(run.results[0])).toBe("pass");
	}, 60_000);

	it("talks as a simulated user until they are done", async () => {
		const suite = defineSuite({
			name: "world",
			agent,
			world: {},
			cases: [
				{
					id: "chat",
					user: {
						persona: "a curious person",
						goal: "know the time",
						model: { provider: "faux", modelId: "faux-1" },
					},
					graders: [
						answered(),
						grader("one user message", (run) => ({ score: run.world?.user.length === 1 ? 1 : 0 })),
					],
				},
			],
		});
		const run = await runSuite(suite, { models: scripted() });
		expect(run.results[0]?.status, JSON.stringify(run.results[0])).toBe("pass");
		expect(run.results[0]?.answer).toBe("It is morning.");
	}, 60_000);

	it("errors a world grader on a suite without a world", async () => {
		const suite = defineSuite({ name: "plain", agent, cases: [{ id: "a", input: "hi", graders: [emailSent()] }] });
		const run = await runSuite(suite, { models: scripted() });
		expect(run.results[0]?.status).toBe("error");
		expect(run.results[0]?.error).toMatch(/needs the suite's `world`/);
	}, 60_000);
});
