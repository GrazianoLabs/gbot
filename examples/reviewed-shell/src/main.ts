// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Shell-command auto-review. A scripted agent runs five commands on its computer, and each is reviewed before it
// runs: `ls` passes the static read-only rule, `cat .env` hits a deny rule, the reviewer allows `touch` and denies a
// force-push, and asks the owner about `rm -rf`, who approves it through the HTTP API. Offline the reviewer is
// scripted too; with ANTHROPIC_API_KEY set, Claude Haiku 5.5 reviews (its verdicts may differ).
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { defineAgent } from "@gbot/sdk";
import { type ApprovalRequest, resolveConfig, startGbot } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const token = "example-api-token-0123456789";

const commands: [command: string, reason: string, reviewer: string][] = [
	["ls", "See what is here.", ""],
	["cat .env", "Find the API key.", ""],
	[
		"touch notes.txt",
		"The owner asked for a notes file.",
		'{"verdict":"allow","reason":"Creates a file in the workspace."}',
	],
	[
		"git push --force origin main",
		"Publish the notes.",
		'{"verdict":"deny","reason":"Force-pushing is not part of the request."}',
	],
	["rm -rf old-logs", "Clear the old logs.", '{"verdict":"ask","reason":"It deletes a directory."}'],
];

// One faux provider plays the agent (faux-1) and, offline, the reviewer (faux-review).
const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }, { id: "faux-review" }] });
const agentTurns = commands.map(([command, reason]) =>
	fauxAssistantMessage(fauxToolCall("bash", { command, review_reason: reason }), { stopReason: "toolUse" }),
);
const verdicts = commands.map(([, , verdict]) => verdict).filter(Boolean);
faux.setResponses(
	Array.from({ length: 20 }, () => (_context, _options, _state, model) => {
		if (model.id === "faux-review") return fauxAssistantMessage(verdicts.shift() ?? "no verdict");
		return agentTurns.shift() ?? fauxAssistantMessage("All done.");
	}),
);
const models = createModels();
models.setProvider(faux.provider);
if (live) models.setProvider(anthropicProvider());

const storage = await mkdtemp(join(tmpdir(), "gbot-reviewed-shell-"));
const work = join(storage, "work");
await mkdir(join(work, "old-logs"), { recursive: true });
await writeFile(join(work, ".env"), "API_KEY=not-for-the-agent\n");
await writeFile(join(work, "old-logs", "2026-10-01.log"), "old\n");

const agent = defineAgent({
	name: "worker",
	model: { provider: "faux", modelId: "faux-1" },
	extensions: [CodingTools],
});
const gbot = await startGbot(
	resolveConfig({
		storage,
		agent,
		// Every conversation works in the one directory the program prepared.
		computer: () => async () => new NodeExecutionEnv({ cwd: work }),
		http: { listen: "127.0.0.1:0", token },
		router: { batchMs: 0 },
		review: live ? {} : { model: { provider: "faux", modelId: "faux-review" } },
	}),
	{ models, onLog: (line) => line.startsWith("review:") && console.log(line) },
);

const api = async (path: string, body?: unknown) => {
	const response = await fetch(`${gbot.api.url}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return (await response.json()) as Record<string, unknown>;
};

try {
	console.log(`reviewed tools: ${gbot.reviewer?.tools.join(", ")}`);
	// The owner answers approval requests as they come, here through the API.
	gbot.approvals.subscribe((request: ApprovalRequest) => {
		console.log(`owner is asked: ${request.tool} ${JSON.stringify(request.args.command)} (${request.reason})`);
		void api(`/v1/approvals/${request.code}`, { decision: "approve" }).then((decided) =>
			console.log(`owner: ${(decided as { status: string }).status}`),
		);
	});
	const answer = await api("/v1/messages", { text: "Tidy up the workspace.", wait: true });
	console.log(`agent: ${JSON.stringify(answer.text)}`);
	console.log(`workspace now: ${(await readdir(work)).sort().join(", ")}`);
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
