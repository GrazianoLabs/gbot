// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Ask a durable agent one question. Uses Anthropic when ANTHROPIC_API_KEY is set, otherwise a scripted faux model.
// Run it twice: the second run finds the stored answer by request ID instead of asking the model again.
import { mkdir } from "node:fs/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { localComputer } from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
} else {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("Hello from a durable agent.")]);
	models.setProvider(faux.provider);
}

const agent = defineAgent({
	name: "hello",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions: "You are a concise assistant running inside gbot.",
});

await mkdir(".data", { recursive: true });
const host = await AgentHost.open({
	agent,
	storage: await openNodeSqliteStorage(`.data/${agent.name}.sqlite`),
	models,
	env: localComputer({ root: ".data/computers" }),
});
const question = process.argv[2] ?? "Say hello in one sentence.";
const result = await host.ask(question, { requestId: `hello:${question}` });
console.log(result.status === "done" ? result.text : `Unanswered: ${result.reason}`);
await host.close();
