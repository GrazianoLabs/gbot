// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Run my-agent end to end: start the server from gbot.config.ts on a temporary storage, ask over the HTTP API, print
// the answers. Offline it uses the suite's scripted model; with ANTHROPIC_API_KEY it uses Claude Haiku 5.5
// (GBOT_MODEL picks another).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig, startGbot } from "@gbot/server";
import config from "../gbot.config.ts";
import { fauxModels } from "./suite.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const offline = live ? undefined : fauxModels();
const token = "example-api-token-0123456789";
const storage = await mkdtemp(join(tmpdir(), "gbot-my-agent-"));
const gbot = await startGbot(
	resolveConfig({
		...config,
		...(offline === undefined ? {} : { model: offline.model }),
		storage,
		http: { listen: "127.0.0.1:0", token },
		router: { batchMs: 0 },
	}),
	offline === undefined ? {} : { models: offline.models },
);

async function ask(text: string): Promise<string> {
	const response = await fetch(`${gbot.api.url}/v1/messages`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ text, wait: true }),
	});
	return ((await response.json()) as { text: string }).text;
}

try {
	console.log(live ? `model: ${gbot.host.agent.model.modelId}` : "model: faux, scripted");
	for (const question of ["Where is my order A100?", "And A101?"]) {
		console.log(`you: ${question}`);
		console.log(`agent: ${await ask(question)}`);
	}
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
