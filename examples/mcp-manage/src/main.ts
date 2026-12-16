// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// MCP servers added while the agent runs. With `manageMcp: true`, the owner adds a server through the API (the
// dashboard's MCP tab and `ergo mcp add` use the same route): gbot checks it, keeps it in the storage with its
// environment value encrypted under GBOT_SECRET_KEY, and restarts in place, so the agent has its tools at once. Here
// the restart is played by closing gbot and starting it again with the same config, as `gbot serve` does.
//
// Uses Claude Haiku 5.5 when ANTHROPIC_API_KEY is set (GBOT_MODEL overrides), otherwise a scripted model that calls
// the forecast tool.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { type Gbot, gbotModels, resolveConfig, startGbot } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
// In a real deployment: `openssl rand -hex 32`, kept in the environment.
process.env.GBOT_SECRET_KEY ??= "example-key-0123456789abcdef0123456789";
const TOKEN = "owner-token-0123456789";

const agent = defineAgent({
	name: "forecaster",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions: "Answer weather questions with your forecast tool, in one sentence.",
});

function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		() => fauxAssistantMessage(fauxToolCall("mcp__weather__forecast", { city: "Vienna" }), { stopReason: "toolUse" }),
		(context: { messages: { role: string; content?: unknown }[] }) => {
			const result = context.messages.findLast((message) => message.role === "toolResult");
			const text = ((result?.content ?? []) as { text?: string }[]).map((block) => block.text ?? "").join("");
			return fauxAssistantMessage(text.replace(/<\/?untrusted-mcp-output[^>]*>/g, "").trim());
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const data = await mkdtemp(join(tmpdir(), "gbot-mcp-manage-"));
const config = resolveConfig(
	{
		agent,
		storage: data,
		http: { listen: "127.0.0.1:0", token: TOKEN },
		router: { batchMs: 0 },
		memory: false,
		helpers: false,
		review: false,
		feedback: false,
		manageMcp: true,
	},
	data,
);
const models = live ? await gbotModels() : scripted();
let restart: () => void = () => {};
const start = () => startGbot(config, { models, restart: () => restart() });

async function call(gbot: Gbot, method: string, path: string, body?: unknown) {
	const response = await fetch(`${gbot.api.url}/v1${path}`, {
		method,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return (await response.json()) as Record<string, unknown>;
}

let gbot = await start();
try {
	console.log(`at start: ${Object.keys(gbot.mcp?.tools ?? {}).length} MCP servers`);
	const restarted = new Promise<void>((done) => {
		restart = done;
	});
	// The entry a server's README gives for Claude, pasted as is; the key is the one value to keep secret.
	const added = await call(gbot, "PUT", "/mcp/servers/weather", {
		command: process.execPath,
		args: [join(import.meta.dirname, "weather-server.ts")],
		env: { WEATHER_KEY: "wk-example-123" },
	});
	console.log(`added weather: ${JSON.stringify(added.test)}, restarting: ${added.restarting}`);
	const kept = await readFile(join(data, "mcp-servers", "forecaster.json"), "utf8");
	console.log(`kept: env ${JSON.stringify(JSON.parse(kept).mcpServers.weather.env)}`);

	await restarted;
	await gbot.close();
	gbot = await start();
	const { servers } = (await call(gbot, "GET", "/mcp")) as {
		servers: { name: string; state: string; tools: string[] }[];
	};
	for (const server of servers)
		console.log(`after the restart: ${server.name} ${server.state}, ${server.tools.join(", ")}`);

	const id = gbot.router.accept({ channel: "http", text: "Weather in Vienna tomorrow?" });
	console.log(`agent: ${((await gbot.router.wait(id)) as { text: string }).text}`);

	await call(gbot, "DELETE", "/mcp/servers/weather");
	await gbot.close();
	gbot = await start();
	console.log(`after removing it: ${Object.keys(gbot.mcp?.tools ?? {}).length} MCP servers`);
} finally {
	await gbot.close();
	await rm(data, { recursive: true, force: true });
}
