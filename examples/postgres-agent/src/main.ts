// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Keep an agent in Postgres instead of a SQLite file. With GBOT_DATABASE_URL set (a `postgres://` URL) the server keeps
// the agent in the schema `gbot_example_pg_notes`; a second server is refused while the first holds it, and after a
// restart the conversation is still there. Without GBOT_DATABASE_URL it runs the same steps on SQLite, so it works
// offline. With ANTHROPIC_API_KEY set it talks to Claude Haiku 5.5 (GBOT_MODEL overrides); otherwise to an echo model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineAgent } from "@gbot/sdk";
import { agentStorageName, echoModels, openAgentStorage, resolveConfig, startGbot } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const url = process.env.GBOT_DATABASE_URL || undefined;
const echo = echoModels();
const storage = await mkdtemp(join(tmpdir(), "gbot-postgres-agent-"));
const config = resolveConfig({
	agent: defineAgent({
		name: "pg-notes",
		model: live ? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" } : echo.model,
		instructions: "You keep short notes for the user. Answer in one sentence.",
	}),
	storage, // offloaded tool output and skills still live in files
	http: { listen: "127.0.0.1:0" },
	...(url === undefined ? {} : { postgres: { url, schemaPrefix: "gbot_example" } }),
});
const options = live ? {} : { models: echo.models };
console.log(url === undefined ? "GBOT_DATABASE_URL is not set: using SQLite" : "using Postgres");
console.log(`storage: ${agentStorageName(config, "pg-notes")}`);

try {
	// 1. Ask a question. The run is stored before the answer comes back.
	let gbot = await startGbot(config, options);
	const note = `note ${new Date().toISOString().slice(0, 10)}`;
	const first = await gbot.host.ask(`Remember this: the demo is on Friday (${note}).`, { requestId: `pg:${note}` });
	console.log(`answer: ${first.status === "done" ? first.text : first.reason}`);

	// 2. One process owns an agent's storage: a second open is refused while this server runs.
	if (url !== undefined) {
		await openAgentStorage(config, "pg-notes").then(
			() => console.log("second open: allowed (unexpected)"),
			(error: Error) => console.log(`second open: ${error.message}`),
		);
	}

	// 3. Restart: a new server reads the same storage and finds the conversation.
	await gbot.close();
	gbot = await startGbot(config, options);
	const view = await gbot.host.root.context(BACKGROUND_CONTEXT);
	const turns = view.entries.filter((entry) => entry.model !== undefined).length;
	console.log(`after restart: ${turns} stored messages`);

	// The same request ID returns the stored answer instead of asking the model again.
	const again = await gbot.host.ask(`Remember this: the demo is on Friday (${note}).`, { requestId: `pg:${note}` });
	console.log(
		`same request ID: ${again.status === "done" && first.status === "done" && again.text === first.text ? "stored answer" : "asked again"}`,
	);
	await gbot.close();
} finally {
	await rm(storage, { recursive: true, force: true });
}
