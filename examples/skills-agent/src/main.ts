// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Skills by domain, offline. The agent has four skills in three directories (finance, travel, writing): two are
// folders in Claude Code's layout, a SKILL.md with the files it needs, and two are single files. The owner sends an
// invoice. The agent loads the invoice-review skill, copies its folder to its computer, runs the checker script that
// came with it, and reports the wrong total. The program then lists what is on the agent's computer. The model is
// scripted unless ANTHROPIC_API_KEY is set.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { resolveConfig, startGbot } from "@gbot/server";
import config from "../gbot.config.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const invoice = {
	supplier: "Tipografia Rossi",
	country: "IT",
	lines: [
		{ item: "Brochures", quantity: 400, unitPrice: 1.2 },
		{ item: "Delivery", quantity: 1, unitPrice: 35 },
	],
	vat: 113.3,
	total: 638.3, // should be 628.30
};

type Message = { role: string; content?: unknown };
function lastResult(context: { messages: readonly Message[] }): string {
	const last = context.messages.findLast((message) => message.role === "toolResult");
	return Array.isArray(last?.content) ? last.content.map((block: { text?: string }) => block.text ?? "").join("") : "";
}

// Offline: the calls a model would make, following the skill step by step.
function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const call = (name: string, args: Record<string, string>) => () => {
		console.log(`tool: ${name} ${args.command ?? args.name ?? args.path}`);
		return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	};
	faux.setResponses([
		call("skill_load", { name: "invoice-review" }),
		call("write", { path: "invoice.json", content: JSON.stringify(invoice, null, "\t") }),
		call("skill_copy", { name: "invoice-review" }),
		call("bash", { command: "node skills/invoice-review/scripts/check-totals.mjs invoice.json" }),
		(context) => fauxAssistantMessage(`Do not pay it yet. The checker says:\n${lastResult(context).trim()}`),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const storage = await mkdtemp(join(tmpdir(), "gbot-skills-"));
const gbot = await startGbot(
	resolveConfig(
		{
			...config,
			model: live ? config.model : { provider: "faux", modelId: "faux-1" },
			storage,
			http: { listen: "127.0.0.1:0" },
			router: { batchMs: 0 },
		},
		join(import.meta.dirname, ".."),
		join(import.meta.dirname, "..", "gbot.config.ts"),
	),
	live ? {} : { models: scripted() },
);

try {
	console.log("skills:");
	for (const skill of gbot.memory?.listSkills() ?? []) {
		const files = skill.files.length === 0 ? "" : ` [${skill.files.join(", ")}]`;
		console.log(`  ${skill.name}${files}: ${skill.description.split(". ")[0]?.replace(/\.$/, "")}.`);
	}
	const id = gbot.router.accept({
		channel: "http",
		text: `Tipografia Rossi sent this invoice. Can I pay it?\n${JSON.stringify(invoice)}`,
	});
	const answer = (await gbot.router.wait(id)) as { text: string };
	console.log(`agent: ${answer.text}`);
	// The agent's computer is a directory per conversation under <storage>/computer; a microVM would hold the same.
	const computer = join(storage, "computer");
	const files = (await readdir(computer, { recursive: true, withFileTypes: true }))
		.filter((entry) => entry.isFile())
		.map((entry) =>
			join(entry.parentPath, entry.name)
				.slice(computer.length + 1)
				.split("/")
				.slice(1)
				.join("/"),
		);
	console.log(`on the agent's computer: ${files.sort().join(", ")}`);
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
