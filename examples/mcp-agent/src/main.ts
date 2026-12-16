// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// MCP tools, offline. A recipes MCP server runs over HTTP with a bearer token, as a remote server would. The agent gets
// its tools as mcp__recipes__*: it looks up a recipe (read-only, so it runs at once) and adds the ingredients to the
// shopping list (a write, so the owner approves it first; here the program approves). The same server also runs on
// the host over stdio. The model is scripted unless ANTHROPIC_API_KEY is set.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { requestText, resolveConfig, startGbot } from "@gbot/server";
import agent from "./agent.ts";
import { startHttpServer } from "./recipes-server.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
type Message = { role: string; content?: unknown };

function lastResult(context: { messages: readonly Message[] }): string {
	const last = context.messages.findLast((message) => message.role === "toolResult");
	return Array.isArray(last?.content) ? last.content.map((block: { text?: string }) => block.text ?? "").join("") : "";
}

// Offline: the calls a model would make.
function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("mcp__recipes__find_recipe", { dish: "pancakes" }), { stopReason: "toolUse" }),
		(context) => {
			console.log(`find_recipe returned:\n${lastResult(context)}`);
			const ingredients = /pancakes: ([^\n]+)/.exec(lastResult(context))?.[1]?.split(", ") ?? [];
			return fauxAssistantMessage(
				fauxToolCall("mcp__recipes__add_to_shopping_list", {
					items: ingredients,
					approval_reason: "The owner wants to make pancakes.",
				}),
				{ stopReason: "toolUse" },
			);
		},
		(context) => fauxAssistantMessage(`Done: ${/The shopping list has \d+ items\./.exec(lastResult(context))?.[0]}`),
		fauxAssistantMessage(fauxToolCall("mcp__pantry__find_recipe", { dish: "omelette" }), { stopReason: "toolUse" }),
		(context) => fauxAssistantMessage(`From the pantry server: ${/omelette: [^\n]+/.exec(lastResult(context))?.[0]}`),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const storage = await mkdtemp(join(tmpdir(), "gbot-mcp-"));
const token = "example-token-0123456789";
const list: string[] = [];
const recipes = await startHttpServer(token, list);
const gbot = await startGbot(
	resolveConfig(
		{
			agent,
			model: live
				? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
				: { provider: "faux", modelId: "faux-1" },
			storage,
			http: { listen: "127.0.0.1:0" },
			router: { batchMs: 0 },
			memory: false,
			mcp: {
				// A remote server: the token would come from the environment, as process.env.RECIPES_TOKEN.
				recipes: { url: recipes.url, headers: { authorization: `Bearer ${token}` } },
				// The same server run on the host over stdio; every tool runs without asking.
				pantry: {
					command: process.execPath,
					args: [join(import.meta.dirname, "recipes-server.ts")],
					tools: ["find_recipe"],
					approval: "none",
				},
			},
		},
		join(import.meta.dirname, ".."),
	),
	{
		...(live ? {} : { models: scripted() }),
		onLog: (line) => {
			if (line.startsWith("mcp:")) console.log(line);
		},
	},
);

try {
	console.log(
		`tools: ${Object.values(gbot.mcp?.tools ?? {})
			.flat()
			.join(", ")}`,
	);
	console.log(`need approval: ${gbot.approvals.tools.filter((name) => name.startsWith("mcp__")).join(", ")}`);
	// The owner approves the write when it is asked, as they would with a Telegram button.
	const stop = gbot.approvals.subscribe((request) => {
		if (request.status !== "pending") return;
		console.log(`approval asked: ${requestText(request, "chat").split("\n")[0]}`);
		void gbot.approvals.decide(request.code, "approve", "example");
	});
	const ask = async (text: string) => {
		const id = gbot.router.accept({ channel: "http", text });
		return ((await gbot.router.wait(id)) as { text: string }).text;
	};
	console.log(`agent: ${await ask("Find the pancake recipe and add its ingredients to my shopping list.")}`);
	console.log(`shopping list: ${list.join(", ")}`);
	console.log(`agent: ${await ask("Use the pantry server: what goes in an omelette?")}`);
	stop();
} finally {
	await gbot.close();
	await new Promise((resolve) => recipes.server.close(resolve));
	await rm(storage, { recursive: true, force: true });
}
