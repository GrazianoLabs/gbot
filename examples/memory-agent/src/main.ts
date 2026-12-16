// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Memory across restarts, offline. In the first run the owner tells the agent about themselves; it saves a profile,
// logs the day and keeps a note. The server stops. In the second run, on the same storage, the profile is in the
// prompt again and the agent finds the note with full-text search, then loads a skill from ./skills. The model is
// scripted unless ANTHROPIC_API_KEY is set.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { resolveConfig, startGbot } from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
type Message = { role: string; content?: unknown; sections?: unknown };

/** What the model was told about memory: the memory section, from the system prompt or a later change. */
function memorySection(context: { systemPrompt?: string; messages: readonly Message[] }): string {
	const changes = context.messages.flatMap((message) =>
		Object.values((message.sections ?? {}) as Record<string, string>),
	);
	const all = [context.systemPrompt ?? "", ...changes].join("\n");
	const blocks = all.match(/<memory>[\s\S]*?<\/memory>/g) ?? [];
	return blocks.at(-1) ?? "";
}

function lastResult(context: { messages: readonly Message[] }): string {
	const last = context.messages.findLast((message) => message.role !== "system");
	return Array.isArray(last?.content) ? last.content.map((block: { text?: string }) => block.text ?? "").join("") : "";
}

// Offline: the calls a model would make. Run 1 saves; run 2 searches and loads a skill.
function scripted(run: 1 | 2) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const call = (name: string, args: Record<string, string>) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	faux.setResponses(
		run === 1
			? [
					call("memory_profile", { text: "The owner is Sam, a nurse in Lisbon, who works night shifts." }),
					call("memory_log", { text: "Sam asked me to remember their passport number location." }),
					call("note_save", { title: "Passport", text: "Sam's passport is in the blue folder, top drawer." }),
					fauxAssistantMessage("Got it, I will remember."),
				]
			: [
					(context) => {
						console.log(`run 2, the prompt's memory:\n${indent(memorySection(context))}`);
						return call("memory_search", { query: "passport" });
					},
					(context) => {
						console.log(`memory_search found:\n${indent(lastResult(context))}`);
						return call("skill_load", { name: "packing-list" });
					},
					(context) => fauxAssistantMessage(`In the blue folder. For packing:\n${lastResult(context)}`),
				],
	);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const storage = await mkdtemp(join(tmpdir(), "gbot-memory-"));
async function start(run: 1 | 2) {
	return startGbot(
		resolveConfig(
			{
				agent,
				model: live
					? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
					: { provider: "faux", modelId: "faux-1" },
				storage,
				http: { listen: "127.0.0.1:0" },
				router: { batchMs: 0 },
				memory: { skills: "skills" },
			},
			join(import.meta.dirname, ".."),
			join(import.meta.dirname, "..", "gbot.config.ts"),
		),
		live ? {} : { models: scripted(run) },
	);
}

try {
	let gbot = await start(1);
	const ask = async (text: string) => {
		const id = gbot.router.accept({ channel: "http", text });
		return ((await gbot.router.wait(id)) as { text: string }).text;
	};
	console.log(
		`agent: ${await ask("Hi, I'm Sam, a night-shift nurse in Lisbon. My passport is in the blue folder, top drawer.")}`,
	);
	const notes = await gbot.memory?.notes();
	console.log(
		`stored: profile ${JSON.stringify((await gbot.memory?.core())?.profile)}, notes ${Object.keys(notes ?? {}).length}`,
	);
	await gbot.close();
	console.log("server restarted");

	gbot = await start(2);
	console.log(
		`skills: ${gbot.memory
			?.listSkills()
			.map((skill) => `${skill.name} (${skill.description})`)
			.join(", ")}`,
	);
	console.log(`agent: ${await ask("Where is my passport? And help me pack for Porto.")}`);
	await gbot.close();
} finally {
	await rm(storage, { recursive: true, force: true });
}

function indent(text: string): string {
	return text
		.split("\n")
		.map((line) => `  | ${line}`)
		.join("\n");
}
