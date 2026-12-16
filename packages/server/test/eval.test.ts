// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	answerEquals,
	answerIncludes,
	answerJson,
	answerMatches,
	budget,
	type CaseRun,
	casesFromGym,
	command,
	computerCheck,
	defineSuite,
	grader,
	gymLines,
	jsonIn,
	partialMatch,
	runSuite,
	summarize,
	testMachine,
	toolCalled,
	toolNotCalled,
	toolOrder,
} from "../src/index.ts";

const lookup = defineTool({
	name: "lookup",
	description: "Look a word up.",
	parameters: Type.Object({ word: Type.String() }),
	replay: "safe",
	execute: async ({ word }) => {
		if (word === "boom") throw new Error("no such word");
		return { output: [{ type: "text", text: `${word}: a word` }] };
	},
});

const agent = defineAgent({
	name: "words",
	model: { provider: "faux", modelId: "faux-1" },
	instructions: "Be brief.",
	tools: [lookup],
});

/** A faux model that answers each request with `step(context)`, refilled before every request. */
function scripted(step: (context: Context) => ReturnType<typeof fauxAssistantMessage>) {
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

function lastUser(context: Context): string {
	const content = context.messages.findLast((message) => message.role === "user")?.content;
	return typeof content === "string"
		? content
		: (content ?? []).map((p) => (p.type === "text" ? p.text : "")).join("");
}

/** Looks the word up when asked to, then answers `<word> means a word`; otherwise echoes. */
const models = scripted((context) => {
	const question = lastUser(context);
	const result = context.messages.at(-1)?.role === "toolResult";
	const word = /define (\w+)/.exec(question)?.[1];
	if (word !== undefined && !result)
		return fauxAssistantMessage(fauxToolCall("lookup", { word }), { stopReason: "toolUse" });
	if (word !== undefined) return fauxAssistantMessage(`${word} means a word`);
	return fauxAssistantMessage(`echo: ${question}`);
});

function fakeRun(partial: Partial<CaseRun>): CaseRun {
	return {
		suite: "s",
		case: { id: "c", input: "x" },
		sample: 0,
		inputs: ["x"],
		answers: [partial.answer ?? ""],
		answer: "",
		toolCalls: [],
		rollouts: [],
		metrics: {
			turns: 1,
			requests: 1,
			toolCalls: 0,
			toolErrors: 0,
			inputTokens: 10,
			outputTokens: 5,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0,
			durationMs: 5,
			compactions: 0,
		},
		workdir: "/tmp",
		models,
		effects: [],
		kills: 0,
		exec: async () => ({ code: 0, output: "" }),
		...partial,
	};
}

describe("graders", () => {
	it("score answers", async () => {
		const run = fakeRun({ answer: "  The total is 9.80.\n" });
		expect((await answerEquals("the total is 9.80.", { ignoreCase: true }).grade(run)).score).toBe(1);
		expect((await answerIncludes(["9.80", "euro"]).grade(run)).score).toBe(0.5);
		expect((await answerMatches(/\d+\.\d\d/g).grade(run)).score).toBe(1);
		expect((await answerMatches(/\d+\.\d\d/g).grade(run)).score).toBe(1); // no lastIndex carried over
		const curly = { ...run, answer: "Sadly I won\u2019t be able to \u201cspeak\u201d." };
		expect((await answerMatches(/won't be able/).grade(curly)).score).toBe(1);
		expect((await answerIncludes(["won't", '"speak"']).grade(curly)).score).toBe(1);
	});

	it("find and check JSON", async () => {
		expect(jsonIn('Here: ```json\n{"a": 1}\n``` done')).toEqual({ value: { a: 1 } });
		expect(jsonIn('total {"a": [1, 2]} ok')).toEqual({ value: { a: [1, 2] } });
		expect(jsonIn("none")).toBeUndefined();
		const schema = Type.Object({ a: Type.Number() });
		expect((await answerJson(schema).grade(fakeRun({ answer: '{"a": 2}' }))).score).toBe(1);
		const bad = await answerJson(schema).grade(fakeRun({ answer: '{"a": "2"}' }));
		expect(bad.score).toBe(0);
		expect(bad.reason).toContain("/a");
	});

	it("check tool calls", async () => {
		const call = (name: string, args: Record<string, unknown> = {}) => ({
			name,
			arguments: args,
			output: "",
			error: false,
			turn: 0,
		});
		const run = fakeRun({ toolCalls: [call("read", { path: "a.txt" }), call("write", { path: "b.txt" })] });
		expect((await toolCalled("read", { args: { path: /\.txt$/ } }).grade(run)).score).toBe(1);
		expect((await toolCalled("read", { args: { path: "c.txt" } }).grade(run)).score).toBe(0);
		expect((await toolCalled("read", { max: 0 }).grade(run)).score).toBe(0);
		expect((await toolNotCalled("bash").grade(run)).score).toBe(1);
		expect((await toolOrder(["read", "write"]).grade(run)).score).toBe(1);
		expect((await toolOrder(["write", "read"]).grade(run)).score).toBe(0);
		expect(partialMatch({ a: { b: 1, c: 2 } }, { a: { b: 1 } })).toBe(true);
		expect(partialMatch([1, 2], [1])).toBe(false);
	});

	it("check a budget", async () => {
		const result = await budget({ tokens: 10, requests: 3 }).grade(fakeRun({}));
		expect(result.score).toBe(0);
		expect(result.reason).toBe("tokens 15 > 10");
	});

	it("run a command grader with the sample on stdin", async () => {
		const script =
			"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const r=JSON.parse(s);" +
			"console.log('noise');console.log(JSON.stringify({score:r.answer==='yes'?1:0.25,reason:r.case}))})";
		const ok = await command([process.execPath, "-e", script]).grade(fakeRun({ answer: "yes" }));
		expect(ok).toEqual({ score: 1, reason: "c" });
		expect((await command([process.execPath, "-e", script]).grade(fakeRun({ answer: "no" }))).score).toBe(0.25);
		await expect(command([process.execPath, "-e", "process.exit(3)"]).grade(fakeRun({}))).rejects.toThrow(
			"exited with 3",
		);
		await expect(
			command([process.execPath, "-e", "console.log('{\"score\": 2}')"]).grade(fakeRun({})),
		).rejects.toThrow("from 0 to 1");
	});
});

describe("suites", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-eval-test-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("reject bad suites", () => {
		expect(() => defineSuite({ name: "s", agent, cases: [] })).toThrow("no cases");
		expect(() => defineSuite({ name: "s", agent, cases: [{ id: "a", input: "x" }] })).toThrow("no grader");
		const twice = [
			{ id: "a", input: "x", graders: [answerIncludes("x")] },
			{ id: "a", input: "y", graders: [answerIncludes("y")] },
		];
		expect(() => defineSuite({ name: "s", agent, cases: twice })).toThrow("appears twice");
	});

	it("run cases in fresh storages, grade them and write results", async () => {
		let setups = 0;
		const suite = defineSuite({
			name: "words",
			agent,
			k: 2,
			cases: [
				{
					id: "define",
					input: "define cat",
					setup: async () => {
						setups++;
					},
					graders: [
						toolCalled("lookup", { args: { word: "cat" }, required: true }),
						answerIncludes("cat means", { weight: 3 }),
					],
				},
				// Two inputs, one after the other; a fresh storage means the second sees only the first.
				{
					id: "two",
					input: ["one", "two"],
					graders: [
						answerEquals("echo: two"),
						grader("both answered", (run) => ({ score: run.answers.length === 2 ? 1 : 0 })),
					],
				},
				// A failed required grader fails the case although the reward is high.
				{
					id: "weighted",
					input: "hello",
					graders: [answerIncludes("echo", { weight: 9 }), answerIncludes("nope", { required: true })],
				},
				// A grader that throws marks the sample an error, outside the mean.
				{
					id: "broken",
					input: "x",
					graders: [
						grader("throws", () => {
							throw new Error("bad grader");
						}),
					],
				},
				{ id: "tool-error", input: "define boom", graders: [toolCalled("lookup")] },
			],
		});
		const run = await runSuite(suite, { models, outDir: dir, concurrency: 3 });
		expect(setups).toBe(2);
		const by = (id: string) => run.results.filter((result) => result.case === id);
		expect(by("define").map((r) => r.status)).toEqual(["pass", "pass"]);
		expect(by("define")[0]?.reward).toBe(1);
		expect(by("two")[0]?.status).toBe("pass");
		expect(by("weighted")[0]?.status).toBe("fail");
		expect(by("weighted")[0]?.reward).toBeCloseTo(0.9);
		expect(by("broken")[0]?.status).toBe("error");
		expect(by("broken")[0]?.error).toContain("bad grader");
		expect(by("tool-error")[0]?.metrics.toolErrors).toBe(1);

		const { summary } = run;
		expect(summary.samples).toBe(10);
		expect(summary.errors).toBe(2);
		expect(summary.cases).toBe(5);
		expect(summary.passAtK).toBe(0.75); // define, two, tool-error pass; weighted fails; broken is left out
		expect(summary.passHatK).toBe(0.75);
		expect(summary.toolCalls).toBe(4);

		const lines = (await readFile(join(run.dir as string, "rollouts.jsonl"), "utf8")).trim().split("\n");
		const rollouts = lines.map((line) => JSON.parse(line));
		expect(rollouts.filter((r) => r.gbot.eval.case === "two")).toHaveLength(4); // 2 turns × 2 samples
		expect(rollouts.find((r) => r.gbot.eval.case === "define").reward).toBe(1);
		expect(await readFile(join(run.dir as string, "report.md"), "utf8")).toContain("**weighted** (sample 0, fail)");
		expect(JSON.parse(await readFile(join(run.dir as string, "summary.json"), "utf8")).suite).toBe("words");
	});

	it("filter cases by ID or tag and replace the model", async () => {
		const suite = defineSuite({
			name: "words",
			agent,
			cases: [
				{ id: "a", input: "x", tags: ["t"], graders: [answerIncludes("x")] },
				{ id: "b", input: "y", graders: [answerIncludes("y")] },
			],
		});
		const run = await runSuite(suite, { models, only: ["t"], model: { provider: "faux", modelId: "faux-1" } });
		expect(run.results.map((r) => r.case)).toEqual(["a"]);
		expect(run.summary.model).toBe("faux/faux-1");
		await expect(runSuite(suite, { models, only: ["zzz"] })).rejects.toThrow("no case matches");
	});

	it("time out a sample as an error", async () => {
		const wait = defineTool({
			name: "wait",
			description: "Wait.",
			parameters: Type.Object({}),
			replay: "safe",
			execute: async () => {
				await new Promise((resolve) => setTimeout(resolve, 500));
				return { output: [{ type: "text", text: "done" }] };
			},
		});
		const waiter = defineAgent({ ...agent, name: "waiter", tools: [wait] });
		const slow = scripted((context) =>
			context.messages.at(-1)?.role === "toolResult"
				? fauxAssistantMessage("late")
				: fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
		);
		const suite = defineSuite({
			name: "slow",
			agent: waiter,
			cases: [{ id: "a", input: "x", timeoutMs: 50, graders: [answerIncludes("late")] }],
		});
		const run = await runSuite(suite, { models: slow });
		expect(run.results[0]?.status).toBe("error");
		expect(run.results[0]?.error).toContain("timed out after 50 ms");
	});

	it("give each sample a clean copy of a prepared machine and check its state", async () => {
		// Each sample appends to notes.txt; on a shared computer the second would see the first's line.
		const coder = defineAgent({ ...agent, name: "coder", tools: [], extensions: [CodingTools] });
		const shell = scripted((context) =>
			context.messages.at(-1)?.role === "toolResult"
				? fauxAssistantMessage("done")
				: fauxAssistantMessage(
						fauxToolCall("bash", { command: "echo sample >> ../shared/notes.txt; cat seed.txt" }),
						{
							stopReason: "toolUse",
						},
					),
		);
		let prepared = 0;
		const suite = defineSuite({
			name: "machines",
			agent: coder,
			k: 3,
			machine: testMachine({
				setup: async ({ exec }) => {
					prepared++;
					await exec("mkdir -p shared && echo base > shared/notes.txt");
				},
			}),
			cases: [
				{
					id: "append",
					input: "go",
					setup: async ({ exec }) => {
						await exec("echo seeded > seed.txt");
					},
					graders: [
						computerCheck("cat ../shared/notes.txt", { output: /^base\nsample$/, required: true }),
						computerCheck("test -f missing.txt", { exitCode: 1 }),
						toolCalled("bash"),
					],
				},
			],
		});
		const run = await runSuite(suite, { models: shell });
		expect(prepared).toBe(1);
		expect(run.results.map((result) => result.status)).toEqual(["pass", "pass", "pass"]);
		expect(run.results[0]?.grades[0]?.reason).toBe("exit 0, output as wanted");
		expect(() => defineSuite({ ...suite, computer: () => undefined })).toThrow("not both");
	});

	it("summarize with no graded samples", () => {
		const summary = summarize("s", "m", 1, new Date(), []);
		expect(summary.meanReward).toBeNull();
		expect(summary.passAtK).toBeNull();
	});
});

describe("NeMo Gym JSONL", () => {
	it("round-trips a suite and reads Gym lines", async () => {
		const suite = defineSuite({
			name: "words",
			agent,
			cases: [{ id: "a", input: ["one", "two"], expected: "2", graders: [answerIncludes("2")] }],
		});
		const text = gymLines(suite);
		expect(JSON.parse(text)).toMatchObject({ gbot_case: "a", expected_answer: "2", gbot_suite: "words" });
		const [back] = await casesFromGym({ text });
		expect(back).toMatchObject({ id: "a", input: ["one", "two"], expected: "2" });

		const gym = [
			JSON.stringify({
				responses_create_params: {
					input: [
						{ role: "developer", content: "You solve math." },
						{ role: "user", content: [{ type: "input_text", text: "What is 6 * 7?" }] },
					],
				},
				expected_answer: "42",
			}),
			"",
			JSON.stringify({ responses_create_params: { input: "Say hi" }, id: "hi" }),
		].join("\n");
		const cases = await casesFromGym({ text: gym });
		expect(cases.map((item) => [item.id, item.input])).toEqual([
			["gym-1", ["What is 6 * 7?"]],
			["hi", ["Say hi"]],
		]);
		expect(cases[0]?.graders?.[0]?.name).toBe("answer includes");
		expect(cases[1]?.graders).toEqual([]);
		await expect(casesFromGym({ text: '{"responses_create_params": {"input": []}}' })).rejects.toThrow(
			"no user message",
		);
	});
});
