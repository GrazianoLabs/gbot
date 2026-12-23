// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Child process for crash tests: admits one input, then hangs at the requested point until the parent kills it.
//   node crash-child.ts <sqlite path> model   hangs inside the model call
//   node crash-child.ts <sqlite path> tool    hangs inside the tool call
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AgentHost } from "../../src/index.ts";
import { crashPolicy, crashyAgent, scriptedModels } from "./crashy-agent.ts";

const [path, mode] = process.argv.slice(2);
const forever = () => new Promise<never>(() => {});
// Keep the event loop alive so the process is still running when the parent sends SIGKILL.
setInterval(() => {}, 60_000);

const agent = crashyAgent(async () => {
	if (mode === "routed") return "committed";
	console.log("TOOL_STARTED");
	return forever();
});
const { models, faux } = scriptedModels(
	mode === "model"
		? [
				() => {
					console.log("MODEL_CALLED");
					return forever();
				},
			]
		: [fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" })],
);

if (mode === "routed")
	faux.appendResponses([
		() => {
			console.log("AFTER_TOOL");
			return forever();
		},
	]);
const host = await AgentHost.open({
	extensions:
		mode === "before"
			? [
					defineExtension({
						name: "gbot.pause",
						hooks: [
							hook(GenerationTask, {
								beforeRequest: async () => {
									console.log("BEFORE_PROVIDER");
									return forever();
								},
							}),
						],
					}),
				]
			: [],
	modelPolicy: mode === "routed" || mode === "before" ? crashPolicy : undefined,
	agent,
	storage: await openNodeSqliteStorage(path!),
	models,
});
// Never settles: the parent kills this process while the run is in flight.
await host.ask("Run the job.", { requestId: "job-1" });
