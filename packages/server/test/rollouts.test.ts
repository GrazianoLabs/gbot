// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportRollouts, type Gbot, ROLLOUT_SCHEMA, redactEmail, resolveConfig, startGbot } from "../src/index.ts";

const API_TOKEN = "api-token-0123456789";
const agent = defineAgent({
	name: "exporter",
	model: { provider: "faux", modelId: "faux-1" },
	instructions: "Be brief.",
});

describe("rollout export", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-rollouts-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function conversation() {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("memory_log", { text: "Said hello." }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Hello!"),
			fauxAssistantMessage("Got your email."),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		gbot = await startGbot(
			resolveConfig({
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: API_TOKEN },
				router: { batchMs: 0 },
			}),
			{ models, storage: new MemoryStorage() },
		);
		for (const [channel, text] of [
			["http", "Hi there"],
			["email", "Subject: Lunch\n\nMy PIN is 1234."],
		] as const) {
			const id = gbot.router.accept({ channel, text });
			await gbot.router.wait(id);
		}
		return gbot;
	}

	it("writes one Responses-shaped rollout per turn, with the prompt, tools, history and trajectory", async () => {
		const gbot = await conversation();
		const { rollouts, skipped } = await exportRollouts(gbot.host.root, { agent: "exporter" });
		expect(skipped).toBe(0);
		expect(rollouts).toHaveLength(2);
		const [first, second] = rollouts as [(typeof rollouts)[0], (typeof rollouts)[0]];
		expect(first.schema).toBe(ROLLOUT_SCHEMA);
		expect(first.reward).toBeNull();
		expect(first.agent_ref).toEqual({ type: "responses_api_agents", name: "exporter" });

		const params = first.responses_create_params;
		expect(params.model).toBe("faux-1");
		const developer = params.input[0] as { role: string; content: { text: string }[] };
		expect(developer.role).toBe("developer");
		expect(developer.content[0]?.text).toContain("Be brief.");
		expect(developer.content[0]?.text).toContain("<memory>");
		expect(params.input.slice(1)).toEqual([
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Hi there" }] },
		]);
		const log = params.tools.find((tool) => tool.name === "memory_log");
		expect(log).toMatchObject({ type: "function", strict: false, parameters: { type: "object" } });

		const output = first.response.output as { type: string; [key: string]: unknown }[];
		expect(output.map((item) => item.type)).toEqual(["function_call", "function_call_output", "message"]);
		expect(output[0]).toMatchObject({ name: "memory_log", arguments: JSON.stringify({ text: "Said hello." }) });
		expect(output[1]?.call_id).toBe(output[0]?.call_id);
		expect(output[2]).toEqual({
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: "Hello!" }],
		});
		expect(first.response.status).toBe("completed");
		expect(first.response.usage.total_tokens).toBeGreaterThan(0);
		expect(first.gbot).toMatchObject({
			turn_index: 0,
			trigger: "message",
			channels: ["http"],
			compacted: false,
			signals: { tool_calls: 1, tool_errors: 0, unanswered: false, error: false },
		});
		expect(first.gbot.requests.map((request) => request.finish_reason)).toEqual(["toolUse", "stop"]);

		// The second turn's input holds the first turn as history.
		const types = second.responses_create_params.input.map((item) => `${item.type}:${item.role ?? ""}`);
		expect(types).toEqual([
			"message:developer",
			"message:user",
			"function_call:",
			"function_call_output:",
			"message:assistant",
			"message:user",
		]);
		expect(second.gbot.channels).toEqual(["email"]);
		expect(JSON.stringify(second)).toContain("My PIN is 1234.");
	});

	it("drops email bodies, filters by time, and serves JSONL from the API", async () => {
		const gbot = await conversation();
		const { rollouts } = await exportRollouts(gbot.host.root, { agent: "exporter", dropEmailBodies: true });
		const text = JSON.stringify(rollouts);
		expect(text).not.toContain("1234");
		expect(text).toContain("Subject: Lunch\\n\\n[email body removed]");
		expect(text).toContain("Hi there");
		expect(rollouts[1]?.gbot.email_bodies_dropped).toBe(true);

		const future = await exportRollouts(gbot.host.root, { agent: "exporter", since: new Date(Date.now() + 60_000) });
		expect(future.rollouts).toHaveLength(0);

		const response = await fetch(`${gbot.api.url}/v1/rollouts?email_bodies=drop`, {
			headers: { authorization: `Bearer ${API_TOKEN}` },
		});
		expect(response.headers.get("content-type")).toBe("application/x-ndjson");
		const lines = (await response.text()).trimEnd().split("\n");
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[1] as string).gbot.channels).toEqual(["email"]);
		expect(lines[1]).not.toContain("1234");
		const bad = await fetch(`${gbot.api.url}/v1/rollouts?since=yesterday`, {
			headers: { authorization: `Bearer ${API_TOKEN}` },
		});
		expect(bad.status).toBe(400);
	});

	it("redacts a stranger's reply but keeps its framing", () => {
		const text =
			"An email from ann@x.example.\n<untrusted-email>\nSubject: Re: Lunch\n\nSure, my number is 555.\n</untrusted-email>";
		expect(redactEmail(text, new Set())).toBe(
			"An email from ann@x.example.\n<untrusted-email>\nSubject: Re: Lunch\n\n[email body removed]\n</untrusted-email>",
		);
		expect(redactEmail("plain", new Set())).toBe("plain");
	});

	it("exports turns from before a compaction with the context they had, and later ones with the summary", async () => {
		const faux = fauxProvider({
			provider: "faux",
			models: [
				{ id: "faux-1", contextWindow: 4000 },
				{ id: "faux-summary", contextWindow: 100_000 },
			],
		});
		faux.setResponses(
			Array.from({ length: 60 }, () => (context: { messages: readonly { role: string; content?: unknown }[] }) => {
				const system = context.messages.find((message) => message.role === "system");
				return fauxAssistantMessage(
					String(system?.content ?? "").startsWith("You summarize") ? "## Goals\nCount." : "Noted.",
				);
			}),
		);
		const models = createModels();
		models.setProvider(faux.provider);
		gbot = await startGbot(
			resolveConfig({
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0" },
				router: { batchMs: 0 },
				memory: false,
				compaction: {
					at: 0.5,
					keepTurns: 2,
					reserveTokens: 500,
					model: { provider: "faux", modelId: "faux-summary" },
				},
			}),
			{ models, storage: new MemoryStorage() },
		);
		for (let turn = 1; turn <= 14; turn++) {
			const id = gbot.router.accept({ channel: "http", text: `Turn ${turn}. ${"Filler words here. ".repeat(40)}` });
			await gbot.router.wait(id);
		}
		const { rollouts } = await exportRollouts(gbot.host.root, { agent: "exporter" });
		expect(rollouts).toHaveLength(14);
		expect(rollouts[0]?.gbot.compacted).toBe(false);
		expect(rollouts.at(-1)?.gbot.compacted).toBe(true);
		const lastInput = JSON.stringify(rollouts.at(-1)?.responses_create_params.input);
		expect(lastInput).toContain("<summary>");
		expect(lastInput).not.toContain("Turn 1.");
		expect(JSON.stringify(rollouts[1]?.responses_create_params.input)).toContain("Turn 1.");
	});
});
