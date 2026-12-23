// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// OpenRouter with routing: four calculator agents, each on a `providers` entry that is OpenRouter with settings.
//   - `openrouter-private` sends `provider: { zdr: true, data_collection: "deny" }`: only endpoints that keep no data.
//   - `openrouter-light` runs `openrouter/auto`, the Auto Router, limited to a list of cheap models. The request is
//     priced by the model the router picked, so it counts against the budget.
//   - the Qwen4 tier requires ZDR and parameter support, denies data collection and disables provider fallback.
//   - the fast tier asks for `openai/gpt-6-luna:nitro`, a routing variant: the fastest provider of that model.
//
// Run offline by default, even with a key in the environment. Use --qwen4 for just the strict route.
// Add --live with OPENROUTER_API_KEY to send the selected synthetic requests to OpenRouter.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { type AgentConfig, resolveConfig, startGbot } from "@gbot/server";
import { Type } from "typebox";

const add = defineTool({
	name: "add",
	description: "Add two numbers and return the sum.",
	parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
	replay: "safe",
	execute: async ({ a, b }) => ({ output: [{ type: "text", text: String(a + b) }] }),
});

const calculator = (name: string) =>
	defineAgent({
		name,
		// Replaced per entry below by `model`.
		model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
		instructions: "Use the add tool for arithmetic. Reply with only the equation and its result, such as 1 + 1 = 2.",
		tools: [add],
	});

// The stand-in for OpenRouter: answers POST /chat/completions as a stream of chunks. For `openrouter/auto` it answers
// as the model the router would pick, and names that model, as OpenRouter does.
type ChatMessage = { role: string; content?: unknown };
type Params = { model: string; messages: ChatMessage[]; provider?: unknown; plugins?: unknown };
const requests = new Map<string, string>();
const fake = createServer((request: IncomingMessage, response: ServerResponse) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const params = JSON.parse(body) as Params;
		const extras = [
			params.provider === undefined ? "" : ` provider=${JSON.stringify(params.provider)}`,
			params.plugins === undefined ? "" : ` plugins=${JSON.stringify(params.plugins)}`,
		].join("");
		requests.set(params.model, `model=${params.model}${extras}`);
		const answeredBy = params.model === "openrouter/auto" ? "google/gemini-3.5-flash-lite" : params.model;
		const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
			`data: ${JSON.stringify({ id: "gen-1", model: answeredBy, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
		const usage = `data: ${JSON.stringify({
			id: "gen-1",
			model: answeredBy,
			choices: [],
			usage: {
				...(params.model === "openrouter/auto" ? { cost: 0.012, is_byok: false } : {}),
				prompt_tokens: 100_000,
				completion_tokens: 10_000,
				total_tokens: 110_000,
			},
		})}\n\n`;
		response.writeHead(200, { "content-type": "text/event-stream" });
		const last = params.messages.at(-1);
		if (last?.role === "tool") {
			response.write(chunk({ role: "assistant", content: `2 + 3 = ${String(last.content)}` }));
			response.write(chunk({}, "stop"));
		} else {
			const call = {
				index: 0,
				id: "call_1",
				type: "function",
				function: { name: "add", arguments: '{"a":2,"b":3}' },
			};
			response.write(chunk({ role: "assistant", tool_calls: [call] }));
			response.write(chunk({}, "tool_calls"));
		}
		response.end(`${usage}data: [DONE]\n\n`);
	});
});

const flags = process.argv.slice(2);
if (flags.some((flag) => flag !== "--live" && flag !== "--qwen4")) throw new Error("Use --qwen4 and/or --live");
const live = flags.includes("--live");
if (live && !process.env.OPENROUTER_API_KEY?.trim()) throw new Error("--live requires OPENROUTER_API_KEY");
let baseUrl: string | undefined;
if (!live) {
	await new Promise<void>((done) => fake.listen(0, "127.0.0.1", done));
	baseUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api/v1`;
	process.env.OPENROUTER_API_KEY = "offline"; // the stand-in takes any key
}
const at = baseUrl === undefined ? {} : { baseUrl };

const agents: AgentConfig[] = [
	{ agent: calculator("qwen4"), model: { provider: "openrouter-strict", modelId: "qwen/qwen4-35b-a3b" } },
	{ agent: calculator("private"), model: { provider: "openrouter-private", modelId: "google/gemini-3.7-flash" } },
	{ agent: calculator("light"), model: { provider: "openrouter-light", modelId: "openrouter/auto" } },
	{ agent: calculator("fast"), model: { provider: "openrouter-private", modelId: "openai/gpt-6-luna:nitro" } },
];

const storage = await mkdtemp(join(tmpdir(), "gbot-openrouter-"));
const gbot = await startGbot(
	resolveConfig({
		storage,
		http: { listen: "127.0.0.1:0" },
		providers: {
			"openrouter-strict": {
				openrouter: {
					...at,
					routing: { zdr: true, data_collection: "deny", require_parameters: true, allow_fallbacks: false },
				},
			},
			"openrouter-private": { openrouter: { ...at, routing: { zdr: true, data_collection: "deny" } } },
			"openrouter-light": {
				openrouter: {
					...at,
					autoRouter: { allowedModels: ["google/gemini-3*-flash*", "openai/gpt-6-luna"], costTier: "low" },
				},
			},
		},
		agents: flags.includes("--qwen4") ? agents.filter((entry) => entry.agent.name === "qwen4") : agents,
	}),
	{ onLog: (line) => console.log(line) },
);

try {
	for (const agent of gbot.agents) {
		const result = await agent.host.ask("What is 2 + 3?");
		const model = agents.find((entry) => entry.agent.name === agent.name)?.model;
		const [today] = await agent.usage.days(1);
		console.log(
			`${agent.name} (${model?.provider}/${model?.modelId}): ${
				result.status === "done" ? result.text : `${result.reason}${result.detail ? ` (${result.detail})` : ""}`
			}; spent $${(today?.usd ?? 0).toFixed(4)}`,
		);
	}
	for (const line of requests.values()) console.log(`OpenRouter got ${line}`);
} finally {
	await gbot.close();
	if (!live) fake.close();
	await rm(storage, { recursive: true, force: true });
}
