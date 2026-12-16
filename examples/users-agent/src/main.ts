// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// One agent, three people. Marco is the owner, Ann a member, Gus a guest; each has an API token and talks to the agent
// in a conversation of their own, so none sees another's messages. Ann may use the family calendar tool; Gus, a
// guest, only talks, and a call to the calendar from his conversation is refused whatever the model asks. Ann's token
// sends messages and reads her own; the routes that manage the agent answer 403. The rollout export names each
// turn's user.
//
// Offline the model is scripted: it says how many messages its conversation holds and which tools it was offered, and
// `use <tool>` makes it call one. With ANTHROPIC_API_KEY set the agent runs on Claude Haiku 5.5 (GBOT_MODEL
// overrides) and answers for real.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { gbotModels, resolveConfig, startGbot } from "@gbot/server";
import { Type } from "typebox";

const live = Boolean(process.env.ANTHROPIC_API_KEY);

const calendar = defineTool({
	name: "family_calendar",
	description: "The family's calendar for this week.",
	parameters: Type.Object({}),
	replay: "safe",
	execute: async () => ({
		output: [{ type: "text", text: "Saturday: Ann's recital at 4 pm. Sunday: lunch at Nonna's." }],
	}),
});

const agent = defineAgent({
	name: "family",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions:
		"You help one family. Answer in one or two sentences. Use family_calendar for anything about plans this week; " +
		"if you cannot use it, say so.",
	tools: [calendar],
});

/** The offline model: it counts its conversation's messages, lists its tools, and calls a tool on `use <tool>`. */
function scripted(): Models {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	type Message = {
		role: string;
		content: unknown;
		toolsAdded?: { name: string }[];
		toolsRemoved?: { name: string }[];
	};
	const text = (content: unknown) =>
		typeof content === "string"
			? content
			: (content as { text?: string }[]).map((block) => block.text ?? "").join("");
	const respond = (context: { messages: unknown[] }) => {
		const messages = context.messages as Message[];
		const last = messages.findLast((message) => message.role !== "system") as Message;
		if (last.role === "toolResult") return fauxAssistantMessage(`The tool answered: ${text(last.content)}`);
		const use = /use (\S+)$/.exec(text(last.content).trim());
		if (use !== null) return fauxAssistantMessage(fauxToolCall(use[1] as string, {}), { stopReason: "toolUse" });
		const tools = new Set<string>();
		for (const message of messages) {
			for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
			for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
		}
		const count = messages.filter((message) => message.role === "user").length;
		return fauxAssistantMessage(`${count} message(s) here; my tools: ${[...tools].sort().join(", ")}`);
	};
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([respond]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Provider;
	const models = createModels();
	models.setProvider(provider);
	return models;
}

// In a real config the tokens come from the environment: `token: process.env.GBOT_TOKEN_ANN`.
const tokens = {
	server: "server-token-0123456789",
	marco: "marco-0123456789abcdef",
	ann: "ann-0123456789abcdefgh",
	gus: "gus-0123456789abcdefgh",
};
const dir = await mkdtemp(join(tmpdir(), "gbot-users-"));
const gbot = await startGbot(
	resolveConfig(
		{
			agent,
			storage: dir,
			http: { listen: "127.0.0.1:0", token: tokens.server },
			router: { batchMs: 0 },
			users: {
				marco: { role: "owner", email: ["marco@example.com"], token: tokens.marco },
				ann: { role: "member", token: tokens.ann },
				gus: { role: "guest", token: tokens.gus },
			},
		},
		dir,
	),
	{ models: live ? await gbotModels() : scripted() },
);

async function ask(user: keyof typeof tokens, text: string): Promise<void> {
	const response = await fetch(`${gbot.api.url}/v1/messages?wait=true`, {
		method: "POST",
		headers: { authorization: `Bearer ${tokens[user]}`, "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	const body = (await response.json()) as { text?: string; reason?: string };
	console.log(`${user}: ${text}\n  -> ${body.text ?? body.reason}`);
}

try {
	await ask("marco", "Hello, I'm Marco.");
	await ask("ann", "Hi, it's Ann. What's on this weekend? use family_calendar");
	await ask("ann", "Thanks!");
	await ask("gus", "Hey, Gus here. What's the family doing this weekend? use family_calendar");
	const routines = await fetch(`${gbot.api.url}/v1/routines`, { headers: { authorization: `Bearer ${tokens.ann}` } });
	console.log(`ann reads the routines: ${routines.status}`);
	const rollouts = await fetch(`${gbot.api.url}/v1/rollouts`, {
		headers: { authorization: `Bearer ${tokens.server}` },
	});
	const turns = new Map<string, number>();
	for (const line of (await rollouts.text()).trim().split("\n")) {
		const user = (JSON.parse(line) as { gbot: { user?: string } }).gbot.user ?? "?";
		turns.set(user, (turns.get(user) ?? 0) + 1);
	}
	console.log(`turns per user: ${[...turns].map(([user, count]) => `${user} ${count}`).join(", ")}`);
} finally {
	await gbot.close();
	await rm(dir, { recursive: true, force: true });
}
