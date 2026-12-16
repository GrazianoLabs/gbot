// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Give an agent its own tool. Each tool call runs as a durable task: its intent is stored before `execute()` runs.
// Uses Anthropic when ANTHROPIC_API_KEY is set, otherwise a faux model scripted to call the tool once. The storage is
// .data/calculator.sqlite, kept between runs so you can read the tool call and its task in it.
import { mkdir } from "node:fs/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";
import { Type } from "typebox";

const add = defineTool({
	name: "add",
	description: "Add two numbers and return the sum.",
	parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
	// A pure function is safe to run again if the process dies mid-call. Leave this out for tools with side effects:
	// the model then gets an `interrupted` error result instead of a second run.
	replay: "safe",
	execute: async ({ a, b }) => {
		console.log(`tool add(${a}, ${b})`);
		return { output: [{ type: "text", text: String(a + b) }] };
	},
});

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
} else {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		// Turn 1: the model asks for the tool.
		fauxAssistantMessage(fauxToolCall("add", { a: 2, b: 3 }), { stopReason: "toolUse" }),
		// Turn 2: the model answers from the tool result it was sent.
		(context) => {
			const result = context.messages.findLast((message) => message.role === "toolResult");
			const sum = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("");
			return fauxAssistantMessage(`2 + 3 = ${sum}`);
		},
	]);
	models.setProvider(faux.provider);
}

const agent = defineAgent({
	name: "calculator",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions: "Use the add tool for arithmetic. Reply with the equation and its result.",
	tools: [add],
});

await mkdir(".data", { recursive: true });
const host = await AgentHost.open({
	agent,
	storage: await openNodeSqliteStorage(`.data/${agent.name}.sqlite`),
	models,
});
const result = await host.ask("What is 2 + 3?");
console.log(result.status === "done" ? result.text : `Unanswered: ${result.reason}`);
await host.close();
