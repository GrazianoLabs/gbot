// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { answered, defineSuite, gymVerify, judge, runSuite } from "../src/index.ts";

const agent = defineAgent({
	name: "writer",
	model: { provider: "faux", modelId: "faux-1" },
	instructions: "Be brief.",
});

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

function scripted(provider: string, id: string, step: (context: Context) => ReturnType<typeof fauxAssistantMessage>) {
	const faux = fauxProvider({ provider, models: [{ id }] });
	return new Proxy(faux.provider, {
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
}

const prompts: string[] = [];

/** The agent thanks when asked to; the judge (as Sonnet 5.5) scores `polite` by whether the answer thanks. */
function models(verdict?: (prompt: string) => string) {
	const result = createModels();
	result.setProvider(
		scripted("faux", "faux-1", (context) => {
			const asked = text(context.messages.at(-1)?.content);
			return fauxAssistantMessage(asked.includes("thank") ? "Thanks so much, Ann!" : "Noted.");
		}),
	);
	result.setProvider(
		scripted("anthropic", "claude-sonnet-5-5", (context) => {
			const prompt = text(context.messages.at(-1)?.content);
			prompts.push(prompt);
			if (verdict !== undefined) return fauxAssistantMessage(verdict(prompt));
			const answer = /## The agent's answer to message 1\n\n(.*)\n/.exec(prompt)?.[1] ?? "";
			const polite = answer.includes("Thanks") ? 1 : 0;
			return fauxAssistantMessage(
				`Here is my verdict:\n\`\`\`json\n${JSON.stringify({
					criteria: [
						{ name: "polite", score: polite, reason: polite ? "it thanks Ann" : "no thanks" },
						{ name: "short", score: 0.5, reason: "fine" },
					],
				})}\n\`\`\``,
			);
		}),
	);
	return result;
}

const rubric = [
	{ name: "polite", description: "The answer thanks the person.", weight: 3 },
	{ name: "short", description: "The answer is one sentence." },
];

describe("judge", () => {
	it("scores each criterion, weights them, and reports its cost apart", async () => {
		prompts.length = 0;
		const suite = defineSuite({
			name: "judged",
			agent,
			cases: [
				{ id: "thanks", input: "Write a thank you to Ann.", graders: [judge(rubric, { passAt: 0.8 })] },
				{ id: "plain", input: "Write to Ann.", graders: [judge(rubric, { passAt: 0.8 })] },
			],
		});
		const run = await runSuite(suite, { models: models() });
		const [thanks, plain] = run.results;
		expect(thanks?.status).toBe("pass");
		expect(thanks?.reward).toBeCloseTo((3 * 1 + 0.5) / 4);
		expect(thanks?.grades[0]?.reason).toBe("polite 1: it thanks Ann; short 0.5: fine");
		expect(plain?.status).toBe("fail");
		expect(plain?.reward).toBeCloseTo(0.5 / 4);
		expect(run.summary.graderCostUsd).toBeGreaterThanOrEqual(0);
		expect(prompts[0]).toContain("## Message 1 from the user\n\nWrite");
		expect(prompts[0]).toContain("- polite: The answer thanks the person.");
	});

	it("marks the sample error when the judge's answer is not the JSON asked for", async () => {
		const suite = defineSuite({
			name: "judged",
			agent,
			cases: [{ id: "a", input: "hi", graders: [answered(), judge("Is it nice?")] }],
		});
		const run = await runSuite(suite, { models: models(() => "It is nice, 9/10.") });
		expect(run.results[0]?.status).toBe("error");
		expect(run.results[0]?.error).toMatch(/did not answer with criteria JSON/);
		// Asked twice, and the error quotes what the judge said.
		expect(run.results[0]?.error).toContain("the judge said: It is nice, 9/10.");
	});

	it("asks again once after a verdict it cannot read, and reads a renamed criterion or a string score", async () => {
		const suite = defineSuite({
			name: "judged",
			agent,
			cases: [{ id: "a", input: "hi", graders: [judge("Is it nice?", { passAt: 0.8 })] }],
		});
		let asked = 0;
		const replies = [
			'{"criteria": [{"name": "rubric", "score": "high"',
			'{"criteria": [{"name": "Niceness", "score": "0.9"}]}',
		];
		const run = await runSuite(suite, { models: models(() => replies[asked++] ?? "") });
		expect(asked).toBe(2);
		expect(run.results[0]?.status, run.results[0]?.error).toBe("pass");
		expect(run.results[0]?.reward).toBeCloseTo(0.9);
	});

	it("checks its rubric", () => {
		expect(() => judge([])).toThrow(/at least one criterion/);
		expect(() =>
			judge([
				{ name: "a", description: "x" },
				{ name: "a", description: "y" },
			]),
		).toThrow(/unique/);
	});
});

describe("gymVerify", () => {
	let server: Server | undefined;
	afterEach(async () => {
		await new Promise((done) => server?.close(done));
		server = undefined;
	});

	/** A resources server: reward 1 when the last output text contains `expected_answer`. */
	async function gym(reward?: (body: Record<string, unknown>) => unknown): Promise<string> {
		const created = createServer((request, response) => {
			let raw = "";
			request.on("data", (chunk: Buffer) => {
				raw += chunk.toString();
			});
			request.on("end", () => {
				if (request.url !== "/verify") return void response.writeHead(404).end();
				const body = JSON.parse(raw) as Record<string, unknown>;
				const output = (body.response as { output: { type: string; content?: { text: string }[] }[] }).output;
				const said = output
					.filter((item) => item.type === "message")
					.flatMap((item) => item.content ?? [])
					.map((part) => part.text)
					.join("");
				const value = reward?.(body) ?? (said.includes(String(body.expected_answer)) ? 1 : 0);
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ ...body, reward: value, matched: value === 1 }));
			});
		});
		server = created;
		await new Promise<void>((done) => created.listen(0, "127.0.0.1", done));
		return `http://127.0.0.1:${(created.address() as AddressInfo).port}`;
	}

	it("takes the reward a Gym server's /verify gives the last turn", async () => {
		const url = await gym();
		const suite = defineSuite({
			name: "gym",
			agent,
			cases: [
				{ id: "yes", input: "Say thank you.", expected: "Thanks", graders: [gymVerify(url)] },
				{ id: "no", input: "Say anything.", expected: "Thanks", graders: [gymVerify(url)] },
			],
		});
		const run = await runSuite(suite, { models: models() });
		expect(run.results.map((result) => [result.case, result.status, result.reward])).toEqual([
			["yes", "pass", 1],
			["no", "fail", 0],
		]);
		expect(run.results[0]?.grades[0]?.reason).toBe('reward 1 (expected_answer="Thanks", matched=true)');
	});

	it("errors on a reward out of range unless it is scaled", async () => {
		const url = await gym(() => 7);
		const cases = (graders: ReturnType<typeof gymVerify>[]) => [{ id: "a", input: "hi", graders }];
		const bad = await runSuite(defineSuite({ name: "g", agent, cases: cases([gymVerify(url)]) }), {
			models: models(),
		});
		expect(bad.results[0]?.error).toMatch(/reward 7 is not from 0 to 1/);
		const scaled = await runSuite(
			defineSuite({ name: "g", agent, cases: cases([gymVerify(url, { scale: (reward) => reward / 10 })]) }),
			{ models: models() },
		);
		expect(scaled.results[0]?.reward).toBeCloseTo(0.7);
	});
});
