// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Child process for crash tests: admits one input, then hangs at the requested point until the parent kills it.
//   node crash-child.ts <sqlite path> model   hangs inside the model call
//   node crash-child.ts <sqlite path> tool    hangs inside the tool call
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AgentHost } from "../../src/index.ts";
import { crashyAgent, scriptedModels } from "./crashy-agent.ts";

const [path, mode] = process.argv.slice(2);
const forever = () => new Promise<never>(() => {});
// Keep the event loop alive so the process is still running when the parent sends SIGKILL.
setInterval(() => {}, 60_000);

const agent = crashyAgent(async () => {
	console.log("TOOL_STARTED");
	return forever();
});
const { models } = scriptedModels(
	mode === "model"
		? [
				() => {
					console.log("MODEL_CALLED");
					return forever();
				},
			]
		: [fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" })],
);

const host = await AgentHost.open({ agent, storage: await openNodeSqliteStorage(path!), models });
// Never settles: the parent kills this process while the run is in flight.
await host.ask("Run the job.", { requestId: "job-1" });
