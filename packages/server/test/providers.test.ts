// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { defineAgent } from "@gbot/sdk";
import { describe, expect, it } from "vitest";
import { checkModels, gbotModels, parseModelRef, resolveConfig } from "../src/index.ts";
import { suggestions } from "../src/providers.ts";

const agent = defineAgent({
	name: "a",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions: "",
});

describe("providers", () => {
	it("suggests the newest models that share the longest start with an unknown ID", () => {
		const ids = ["gpt-4o", "gpt-5.5", "gpt-6-sol", "gpt-6.1-sol", "o3", "gpt-5.6-luna"];
		expect(suggestions(ids, "gpt-9-mega", 3)).toEqual(["gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-luna"]);
		expect(suggestions(ids, "zzz", 2)).toHaveLength(2);
	});

	it("registers the tested providers and the config's OpenAI-compatible servers", async () => {
		const models = await gbotModels({
			providers: { local: { baseUrl: "http://127.0.0.1:1/v1/", models: [{ id: "qwen3:14b", images: true }] } },
		});
		expect(models.getProviders().map((provider) => provider.id)).toEqual(
			expect.arrayContaining(["anthropic", "openai", "xai", "openrouter", "local"]),
		);
		const model = models.getModel("local", "qwen3:14b");
		expect(model).toMatchObject({
			api: "openai-completions",
			baseUrl: "http://127.0.0.1:1/v1",
			input: ["text", "image"],
			contextWindow: 32_768,
			cost: { input: 0, output: 0 },
		});
		// A keyless server still counts as configured.
		await expect(
			checkModels(models, [{ where: "agent a", ref: { provider: "local", modelId: "qwen3:14b" } }]),
		).resolves.toBeUndefined();
	});

	it("loads an untested pi-ai provider when a model names it, with a warning", async () => {
		const lines: string[] = [];
		const models = await gbotModels({
			refs: [{ provider: "mistral", modelId: "x" }],
			onLog: (line) => lines.push(line),
		});
		expect(models.getProvider("mistral")).toBeDefined();
		expect(lines).toEqual(["provider mistral is not one gbot tests; it may still work"]);
	});

	it("names every unknown provider, unknown model and missing key at once", async () => {
		const models = await gbotModels();
		const uses = [
			{ where: "agent a", ref: { provider: "nope", modelId: "m" } },
			{ where: "agent b", ref: { provider: "openai", modelId: "gpt-9-mega" } },
		];
		const error = await checkModels(models, uses).catch((caught: Error) => caught);
		expect((error as Error).message).toMatch(/^agent a: no provider nope; known: anthropic, openai, xai, openrouter/);
		expect((error as Error).message).toContain("agent b: openai has no model gpt-9-mega; try ");
		if (!process.env.XAI_API_KEY) {
			await expect(
				checkModels(models, [{ where: "agent c", ref: { provider: "xai", modelId: "grok-4.3" } }]),
			).rejects.toThrow("agent c: xai has no API key: set XAI_API_KEY");
		}
	});

	it("talks to an OpenAI-compatible server, sending the key and the system prompt as a system message", async () => {
		let seen: { authorization?: string; roles: string[] } | undefined;
		const server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk: Buffer) => {
				body += chunk.toString();
			});
			request.on("end", () => {
				const params = JSON.parse(body) as { messages: { role: string }[] };
				seen = { authorization: request.headers.authorization, roles: params.messages.map((m) => m.role) };
				response.writeHead(200, { "content-type": "text/event-stream" });
				const chunk = {
					id: "1",
					object: "chat.completion.chunk",
					model: "m",
					choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
				};
				response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
			});
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		try {
			const port = (server.address() as AddressInfo).port;
			const models = await gbotModels({
				providers: {
					vllm: {
						baseUrl: `http://127.0.0.1:${port}/v1`,
						apiKey: "secret-key",
						models: [{ id: "m", reasoning: true }],
					},
				},
			});
			const answer = await models.complete(models.getModel("vllm", "m") as never, {
				systemPrompt: "Be brief.",
				messages: [{ role: "user", content: "hello", timestamp: 0 }],
			});
			expect(answer.content).toEqual([{ type: "text", text: "hi" }]);
			expect(seen).toEqual({ authorization: "Bearer secret-key", roles: ["system", "user"] });
		} finally {
			server.close();
		}
	});

	it("rejects providers that would not work", () => {
		const config = (providers: unknown) => () => resolveConfig({ agent, providers: providers as never });
		expect(config({ openai: { baseUrl: "http://x/v1", models: [{ id: "m" }] } })).toThrow(
			"openai is a built-in provider",
		);
		expect(config({ local: { baseUrl: "localhost:11434", models: [{ id: "m" }] } })).toThrow(
			"providers.local.baseUrl must be an http(s) URL",
		);
		expect(config({ local: { baseUrl: "http://x/v1", models: [] } })).toThrow(
			"providers.local.models must list at least one model",
		);
		expect(config({ local: { baseUrl: "http://x/v1", apiKey: "", models: [{ id: "m" }] } })).toThrow(
			"apiKey is empty",
		);
		expect(config({ Local: { baseUrl: "http://x/v1", models: [{ id: "m" }] } })).toThrow("lower case letters");
	});

	it("parses --model", () => {
		expect(parseModelRef("claude-sonnet-5-5")).toEqual({ provider: "anthropic", modelId: "claude-sonnet-5-5" });
		expect(parseModelRef("openrouter/qwen/qwen3-32b")).toEqual({ provider: "openrouter", modelId: "qwen/qwen3-32b" });
	});
});
