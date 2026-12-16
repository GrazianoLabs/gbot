// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { localComputer } from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { echoModels, type Gbot, type GbotConfig, type GymRunResult, resolveConfig, startGbot } from "../src/index.ts";

const agent = defineAgent({ name: "gym-agent", model: { provider: "faux", modelId: "faux-1" } });
const TOKEN = "api-token-0123456789";

/** A Gym resources server whose `/verify` rewards an answer that contains the task's `expected_answer`. */
async function fakeVerifier(): Promise<{ server: Server; url: string; bodies: Record<string, unknown>[] }> {
	const bodies: Record<string, unknown>[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => {
			body += chunk.toString();
		});
		request.on("end", () => {
			const parsed = JSON.parse(body) as {
				expected_answer?: string;
				response?: { output?: { type: string; content?: { text: string }[] }[] };
			};
			bodies.push(parsed as Record<string, unknown>);
			const answer = (parsed.response?.output ?? [])
				.flatMap((item) => (item.type === "message" ? (item.content ?? []).map((part) => part.text) : []))
				.join("");
			const reward = answer.includes(parsed.expected_answer ?? "\u0000") ? 1 : 0;
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ reward, checked: true }));
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies };
}

describe("NeMo Gym endpoint", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let verifier: Awaited<ReturnType<typeof fakeVerifier>>;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-gym-"));
		verifier = await fakeVerifier();
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		verifier.server.close();
		await rm(dir, { recursive: true, force: true });
	});

	async function start(gym: GbotConfig["gym"], extra: Partial<GbotConfig> = {}) {
		const echo = echoModels();
		gbot = await startGbot(
			resolveConfig({
				agent,
				model: echo.model,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				gym,
				...extra,
			}),
			{ models: echo.models, storage: new MemoryStorage() },
		);
		return gbot;
	}
	const post = (path: string, body: unknown) =>
		fetch(`${gbot!.api.url}${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});
	const line = (text: string, expected: string) => ({
		responses_create_params: {
			input: [
				{ role: "developer", content: "Ignored: the agent has its own instructions." },
				{ role: "user", content: [{ type: "input_text", text }] },
			],
			tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
		},
		expected_answer: expected,
		task_id: 7,
	});

	it("runs a Gym line on a fresh agent and answers with the rollout and the verifier's reward", async () => {
		const g = await start({ verifyUrl: verifier.url });
		const response = await post("/v1/agents/gym-agent/gym/run", line("the capital is Paris", "Paris"));
		expect(response.status).toBe(200);
		const result = (await response.json()) as GymRunResult;
		expect(result.reward).toBe(1);
		expect(result.task_id).toBe(7);
		expect(result.gbot).toMatchObject({ status: "pass", tools_ignored: 1, turns: 1 });
		expect(JSON.stringify(result.response?.output)).toContain("echo: the capital is Paris");
		expect(verifier.bodies[0]).toMatchObject({ expected_answer: "Paris", task_id: 7 });
		// The live agent was not touched.
		expect(await g.host.pending()).toEqual([]);
		const transcript = (await (
			await fetch(`${g.api.url}/v1/transcript`, { headers: { authorization: `Bearer ${TOKEN}` } })
		).json()) as { items: unknown[] };
		expect(transcript.items).toEqual([]);

		const wrong = (await (await post("/v1/gym/run", line("the capital is Lyon", "Paris"))).json()) as GymRunResult;
		expect(wrong.reward).toBe(0);
	});

	it("runs a line with the sampling settings it asks for, and says so in the rollout", async () => {
		const g = await start(true);
		const asked = line("hi", "hi");
		const result = (await (
			await post("/v1/gym/run", {
				...asked,
				responses_create_params: { ...asked.responses_create_params, temperature: 1, max_output_tokens: 300 },
			})
		).json()) as GymRunResult;
		expect(result.gbot.status).toBe("pass");
		expect(result.gbot.rollout?.sampling).toEqual({ temperature: 1, maxTokens: 300 });
		// A line that asks for none runs with the agent's own, and the live agent keeps its own either way.
		const plain = (await (await post("/v1/gym/run", asked)).json()) as GymRunResult;
		expect(plain.gbot.rollout).not.toHaveProperty("sampling");
		expect(g.host.definition).not.toHaveProperty("sampling");
		const refused = await post("/v1/gym/run", {
			...asked,
			responses_create_params: { ...asked.responses_create_params, temperature: 5 },
		});
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain("temperature must be a number from 0 to 2");
	});

	it("passes /verify through, and refuses bad lines", async () => {
		await start({ verifyUrl: verifier.url });
		const passed = await post("/v1/gym/verify", { expected_answer: "x", response: { output: [] } });
		expect(await passed.json()).toEqual({ reward: 0, checked: true });
		expect((await post("/v1/gym/run", "not json")).status).toBe(400);
		expect((await post("/v1/gym/run", { responses_create_params: { input: [] } })).status).toBe(400);
	});

	it("has a null reward without a verifier, and is off unless set", async () => {
		await start(true);
		const result = (await (await post("/v1/gym/run", line("hi", "hi"))).json()) as GymRunResult;
		expect(result.reward).toBeNull();
		expect(result.gbot.status).toBe("pass");
		await gbot?.close();
		gbot = undefined;
		await start(undefined);
		expect((await post("/v1/gym/run", line("hi", "hi"))).status).toBe(404);
	});

	it("needs a clean machine for an agent whose computer is not local", async () => {
		await expect(start(true, { computer: ({ storage }) => localComputer({ root: storage }) })).rejects.toThrow(
			/gym needs gym.machine/,
		);
	});
});
