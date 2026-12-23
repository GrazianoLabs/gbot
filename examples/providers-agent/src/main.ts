// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// One agent definition on several model providers. A server built from the config gets every provider gbot supports
// (Anthropic, OpenAI, Google, OpenRouter) and the OpenAI-compatible servers listed under `providers`, such as vLLM,
// Ollama or llama.cpp on your own GPU. Before an agent opens, gbot checks its model exists and has a key.
//
// Offline, the program plays an OpenAI-compatible server itself: it streams Chat Completions answers that call the
// `add` tool, then answer from its result. Point it at a real server with GBOT_COMPAT_URL and GBOT_COMPAT_MODEL, and
// set ANTHROPIC_API_KEY, OPENAI_API_KEY or XAI_API_KEY to also ask Claude Haiku, GPT or Grok.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { type AgentConfig, gbotModels, resolveConfig, resolveJobModels, startGbot } from "@gbot/server";
import { Type } from "typebox";

let additions = 0;
const add = defineTool({
	name: "add",
	description: "Add two numbers and return the sum.",
	parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
	replay: "safe",
	execute: async ({ a, b }) => {
		additions++;
		return { output: [{ type: "text", text: String(a + b) }] };
	},
});

const calculator = (name: string) =>
	defineAgent({
		name,
		// Replaced per entry below by `model`.
		model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
		instructions: "Use the add tool for arithmetic. Reply with only the equation and its result, such as 1 + 1 = 2.",
		tools: [add],
	});

// The stand-in server: answers POST /v1/chat/completions as a stream of chunks, the way vLLM and Ollama do.
type ChatMessage = { role: string; content?: unknown; tool_call_id?: string };
const requests: string[] = [];
const fake = createServer((request: IncomingMessage, response: ServerResponse) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const params = JSON.parse(body) as { model: string; messages: ChatMessage[]; tools?: unknown[] };
		requests.push(`${request.url} model=${params.model} tools=${params.tools?.length ?? 0}`);
		if (params.model === "busy") {
			response.writeHead(429, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "At capacity" } }));
			return;
		}
		const last = params.messages.at(-1);
		const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
			`data: ${JSON.stringify({
				id: "chatcmpl-1",
				object: "chat.completion.chunk",
				model: params.model,
				choices: [{ index: 0, delta, finish_reason: finish }],
			})}\n\n`;
		const usage = `data: ${JSON.stringify({
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			model: params.model,
			choices: [],
			usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
		})}\n\n`;
		response.writeHead(200, { "content-type": "text/event-stream" });
		if (last?.role === "tool") {
			response.write(chunk({ role: "assistant", content: `2 + 3 = ${String(last.content)}` }));
			response.write(chunk({}, "stop"));
		} else {
			const call = { index: 0, id: "call_1", type: "function", function: { name: "add", arguments: '{"a":2,' } };
			response.write(chunk({ role: "assistant", tool_calls: [call] }));
			response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: '"b":3}' } }] }));
			response.write(chunk({}, "tool_calls"));
		}
		response.end(`${usage}data: [DONE]\n\n`);
	});
});

const realServer = process.env.GBOT_COMPAT_URL;
if (realServer === undefined) await new Promise<void>((done) => fake.listen(0, "127.0.0.1", done));
const baseUrl = realServer ?? `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;
const localModel = process.env.GBOT_COMPAT_MODEL ?? "qwen3-14b";

const agents: AgentConfig[] = [
	{
		agent: calculator("local"),
		modelPolicy: {
			localOnly: true,
			localProviders: ["local"],
			catalog: {
				busy: { provider: "local", modelId: "busy", tools: true },
				calculator: { provider: "local", modelId: localModel, tools: true },
			},
			routes: {
				primary: {
					order: realServer === undefined ? ["busy", "calculator"] : ["calculator"],
					tools: true,
					minContext: 32_768,
				},
			},
		},
	},
];
if (process.env.ANTHROPIC_API_KEY) {
	agents.push({ agent: calculator("claude"), model: { provider: "anthropic", modelId: "claude-haiku-5-5" } });
}
if (process.env.OPENAI_API_KEY) {
	agents.push({ agent: calculator("gpt"), model: { provider: "openai", modelId: "gpt-5.4-mini" } });
}
if (process.env.XAI_API_KEY) {
	agents.push({ agent: calculator("grok"), model: { provider: "xai", modelId: "grok-4.3" } });
}

const storage = await mkdtemp(join(tmpdir(), "gbot-providers-"));
const gbot = await startGbot(
	resolveConfig({
		storage,
		http: { listen: "127.0.0.1:0" },
		providers: {
			local: {
				baseUrl,
				...(process.env.GBOT_COMPAT_KEY === undefined ? {} : { apiKey: process.env.GBOT_COMPAT_KEY }),
				models: [
					{ id: localModel, contextWindow: 32_768 },
					...(realServer === undefined ? [{ id: "busy", contextWindow: 32768 }] : []),
				],
			},
		},
		agents,
	}),
	{ onLog: (line) => console.log(line) },
);

try {
	for (const agent of gbot.agents) {
		const result = await agent.host.ask("What is 2 + 3?");
		const model = agent.host.agent.model;
		if (agent.name === "local") console.log("policy: local calculator");
		console.log(
			`${agent.name} (${model?.provider}/${model?.modelId}): ${
				result.status === "done" ? result.text : `${result.reason}${result.detail ? ` (${result.detail})` : ""}`
			}`,
		);
	}
	if (!realServer) console.log(`add executions: ${additions}`);
	for (const line of requests) console.log(`server got ${line}`);

	// Side jobs (helpers, compaction, auto-review, the feedback judge) run on Claude Haiku when it has a key, else on
	// the agent's own model; the config's `models` map picks others.
	const local = { provider: "local", modelId: localModel };
	const jobs = await resolveJobModels(
		await gbotModels({ providers: { local: { baseUrl, models: [{ id: localModel }] } } }),
		local,
	);
	console.log(
		`local jobs: ${Object.entries(jobs)
			.map(([job, ref]) => `${job} on ${ref.provider}/${ref.modelId}`)
			.join(", ")}`,
	);
	const [today] = (await gbot.agents[0]?.usage.days(1)) ?? [];
	if (today !== undefined)
		console.log(`local usage today: ${today.requests} requests, ${today.tokens.input} input tokens`);

	// A model gbot cannot find fails at start, with every problem in one message.
	await startGbot(
		resolveConfig({
			storage: join(storage, "wrong"),
			agents: [{ agent: calculator("typo"), model: { provider: "openai", modelId: "gpt-9-mega" } }],
		}),
	).then(
		(server) => server.close(),
		(error: Error) => console.log(`refused: ${error.message}`),
	);
} finally {
	await gbot.close();
	fake.close();
	await rm(storage, { recursive: true, force: true });
}
