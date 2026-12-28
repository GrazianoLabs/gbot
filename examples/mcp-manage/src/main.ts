// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// MCP servers added while the agent runs. With `manageMcp: true`, the owner adds a server through the API (the
// dashboard's MCP tab and `ergo mcp add` use the same route): gbot checks it, keeps it in the storage with its
// environment value encrypted under GBOT_SECRET_KEY, and changes the running agent's tools in place, so the agent has
// them at once, without a restart. The owner can then reload the server, switch it off (its tools go, its settings
// stay) and on again, and remove it.
//
// Uses Claude Haiku 5.5 when ANTHROPIC_API_KEY is set (GBOT_MODEL overrides), otherwise a scripted model that calls
// the forecast tool.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { gbotModels, resolveConfig, startGbot } from "@gbot/server";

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
const gbot = await startGbot(config, { models });

async function call(method: string, path: string, body?: unknown) {
	const response = await fetch(`${gbot.api.url}/v1${path}`, {
		method,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return (await response.json()) as Record<string, unknown>;
}
const servers = () => Object.keys(gbot.mcp?.tools ?? {}).length;

try {
	console.log(`at start: ${servers()} MCP servers`);
	// The entry a server's README gives for Claude, pasted as is; the key is the one value to keep secret.
	const added = await call("PUT", "/mcp/servers/weather", {
		command: process.execPath,
		args: [join(import.meta.dirname, "weather-server.ts")],
		env: { WEATHER_KEY: "wk-example-123" },
	});
	console.log(`added weather: ${JSON.stringify(added.test)}, ${added.state}, tools ${JSON.stringify(added.tools)}`);
	const kept = await readFile(join(data, "mcp-servers", "forecaster.json"), "utf8");
	console.log(`kept: env ${JSON.stringify(JSON.parse(kept).mcpServers.weather.env)}`);

	// No restart: the running agent calls the new tool.
	const id = gbot.router.accept({ channel: "http", text: "Weather in Vienna tomorrow?" });
	console.log(`agent: ${((await gbot.router.wait(id)) as { text: string }).text}`);

	const reloaded = (await call("POST", "/mcp/servers/weather/reload")) as { server: { state: string } };
	console.log(`reloaded weather: ${reloaded.server.state}`);
	await call("POST", "/mcp/servers/weather/disable");
	console.log(
		`disabled: ${servers()} MCP servers, entry kept: ${"weather" in JSON.parse(await readFile(join(data, "mcp-servers", "forecaster.json"), "utf8")).mcpServers}`,
	);
	await call("POST", "/mcp/servers/weather/enable");
	console.log(`enabled again: ${gbot.mcp?.tools.weather?.join(", ")}`);

	await call("DELETE", "/mcp/servers/weather");
	console.log(`after removing it: ${servers()} MCP servers`);
} finally {
	await gbot.close();
	await rm(data, { recursive: true, force: true });
}
