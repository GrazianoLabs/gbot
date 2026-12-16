// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Kill a gbot server with SIGKILL in the middle of a turn, start a new one on the same storage, and watch it finish
// the run. The server process is this same file, started with `--server`.
//
// To look at the storage in between: `node src/main.ts --crash` stops after the kill, and `node src/main.ts --recover`
// is server 2 alone, on the storage the crash left.
//
// Always uses the faux model: the point is the crash, and a scripted model makes its timing exact.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm } from "node:fs/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";
import { Type } from "typebox";

const path = ".data/crash-demo.sqlite";
const isServer = process.argv.includes("--server");
const crashOnly = process.argv.includes("--crash");
const recoverOnly = process.argv.includes("--recover");

// The agent must be the same in both processes; only what its tool does differs.
const deploy = defineTool({
	name: "deploy",
	description: "Deploy the current build.",
	parameters: Type.Object({}),
	// Deploying twice is harmless here, so the tool may run again after a crash.
	replay: "safe",
	execute: async () => {
		if (isServer) {
			console.log("TOOL_STARTED");
			return new Promise<never>(() => {}); // hang until killed
		}
		return { output: [{ type: "text", text: "deployed build 42" }] };
	},
});
const agent = defineAgent({ name: "deployer", model: { provider: "faux", modelId: "faux-1" }, tools: [deploy] });

function models(responses: FauxResponseStep[]) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses(responses);
	const all = createModels();
	all.setProvider(faux.provider);
	return all;
}

if (isServer) {
	// Server 1: accept the input; the model calls `deploy`, which hangs.
	setInterval(() => {}, 60_000);
	const host = await AgentHost.open({
		agent,
		storage: await openNodeSqliteStorage(path),
		models: models([fauxAssistantMessage(fauxToolCall("deploy", {}), { stopReason: "toolUse" })]),
	});
	await host.ask("Deploy the current build.", { requestId: "deploy-1" });
} else {
	if (!recoverOnly) {
		await mkdir(".data", { recursive: true });
		await rm(path, { force: true });

		const server = spawn(process.execPath, [import.meta.filename, "--server"], {
			stdio: ["ignore", "pipe", "inherit"],
		});
		for await (const chunk of server.stdout) if (String(chunk).includes("TOOL_STARTED")) break;
		server.kill("SIGKILL");
		await once(server, "exit");
		console.log("server 1 killed with SIGKILL in the middle of the deploy tool call");
		if (crashOnly) {
			console.log(`stopped before server 2: ${path} is as the crash left it; --recover finishes the run`);
			process.exit(0);
		}
	}

	// Server 2: open the same storage. The run picks up at the tool call; the model is not asked again.
	const host = await AgentHost.open({
		agent,
		storage: await openNodeSqliteStorage(path),
		models: models([
			(context) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("");
				return fauxAssistantMessage(`Done: ${text}.`);
			},
		]),
	});
	const pending = await host.pending();
	console.log(
		`server 2 found ${pending.length} unanswered input(s): ${pending.map((input) => input.requestId).join(", ")}`,
	);
	for (const input of pending) {
		const result = await host.waitForSubmission(input.submissionId);
		console.log(`answer: ${result.status === "done" ? result.text : result.reason}`);
	}
	await host.close();
}
