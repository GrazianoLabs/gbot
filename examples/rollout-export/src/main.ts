// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Rollout export, offline. The owner sends two messages, one by email; the agent logs what it does. Then the agent's
// turns are exported as NeMo Gym rollout JSONL, once in full and once with email bodies dropped, and the first line
// is summarized. The model is scripted unless ANTHROPIC_API_KEY is set.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { exportRollouts, type Rollout, resolveConfig, rolloutLines, startGbot } from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);

function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("memory_log", { text: "Planned the week's groceries." }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("I planned the groceries: pasta, tomatoes and basil."),
		fauxAssistantMessage("Noted: the dentist is on Thursday at 10."),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const storage = await mkdtemp(join(tmpdir(), "gbot-rollouts-"));
const gbot = await startGbot(
	resolveConfig({
		agent,
		model: live
			? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
			: { provider: "faux", modelId: "faux-1" },
		storage,
		http: { listen: "127.0.0.1:0" },
		router: { batchMs: 0 },
	}),
	live ? {} : { models: scripted() },
);

try {
	for (const [channel, text] of [
		["http", "Plan this week's groceries for a pasta night."],
		[
			"email",
			"Subject: Dentist\n\nThe dentist moved my appointment to Thursday at 10. My insurance number is 99-1234.",
		],
	] as const) {
		const id = gbot.router.accept({ channel, text });
		console.log(`agent: ${((await gbot.router.wait(id)) as { text: string }).text}`);
	}

	const full = await exportRollouts(gbot.host.root, { agent: agent.name });
	const file = join(storage, "rollouts.jsonl");
	await writeFile(file, rolloutLines(full.rollouts));
	const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
	console.log(`exported ${lines.length} rollouts`);
	const first = JSON.parse(lines[0] as string) as Rollout;
	const input = first.responses_create_params.input.map((item) => `${item.type}:${item.role ?? ""}`);
	console.log(`turn 0 input: ${input.join(", ")}`);
	const tools = first.responses_create_params.tools.map((tool) => tool.name);
	console.log(
		`turn 0 tools include memory_log and send_to_user: ${tools.includes("memory_log") && tools.includes("send_to_user")}`,
	);
	console.log(`turn 0 output: ${first.response.output.map((item) => item.type).join(", ")}`);
	console.log(`turn 0 reward: ${first.reward}, signals: ${JSON.stringify(first.gbot.signals)}`);
	const second = full.rollouts[1] as Rollout;
	console.log(
		`turn 1 channels: ${second.gbot.channels.join(", ")}, history items: ${second.responses_create_params.input.length - 2}`,
	);
	const body = "The dentist moved my appointment";
	console.log(`full export has the email body: ${JSON.stringify(full.rollouts).includes(body)}`);

	const redacted = await exportRollouts(gbot.host.root, { agent: agent.name, dropEmailBodies: true });
	// Only the email itself is removed: what the agent repeated from it in its own words stays.
	console.log(`redacted export has the email body: ${JSON.stringify(redacted.rollouts).includes(body)}`);
	console.log(`redacted export keeps the subject: ${JSON.stringify(redacted.rollouts).includes("Subject: Dentist")}`);
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
