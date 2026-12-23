// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Routines: a morning briefing from the config, and a reminder the agent schedules itself with its `schedule` tool.
// The server runs on a clock this program moves, so a day passes in a second: the briefing runs at 08:00, the server
// is down for two days, and on restart only the latest missed briefing runs (catchUp "latest"). Routine runs are
// background inputs: nobody waits for their answers, and the agent tells the user with send_to_user.
//
// With ANTHROPIC_API_KEY set, Claude (Haiku 5.5 unless GBOT_MODEL names another) does the work; otherwise a faux
// model scripted to call the same tools.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { type Gbot, type GbotConfig, resolveConfig, startGbot } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
} else {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const userText = (messages: readonly { role: string; content: unknown }[]) => {
		const content = messages.findLast((message) => message.role === "user")?.content;
		return typeof content === "string" ? content : JSON.stringify(content);
	};
	// Every turn: a user message about a reminder schedules it; a routine run tells the user; a tool result ends the turn.
	const respond = (context: { messages: readonly { role: string; content: unknown }[] }) => {
		// A new day can append a system memory update after a settled tool call on restart.
		const last = context.messages.findLast((message) => message.role !== "system");
		if (last?.role === "toolResult") return fauxAssistantMessage("Done.");
		const text = userText(context.messages);
		if (text.startsWith("Remind me")) {
			return fauxAssistantMessage(
				fauxToolCall("schedule", {
					action: "create",
					name: "stretch",
					at: "2026-03-02T10:30:00Z",
					prompt: "Remind the user to stand up and stretch.",
				}),
				{ stopReason: "toolUse" },
			);
		}
		const routine = /^Routine "([^"]+)" \(([^)]*)\)/.exec(text);
		const message =
			routine?.[1] === "stretch" ? "Time to stand up and stretch." : `Morning briefing (${routine?.[2]}).`;
		return fauxAssistantMessage(fauxToolCall("send_to_user", { text: message }), { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: 50 }, () => respond));
	models.setProvider(faux.provider);
}

const agent = defineAgent({
	name: "assistant",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions:
		"You are a personal assistant inside gbot. The user's time zone is UTC. For reminders, use the schedule tool " +
		"with `at`. When a routine runs, do what it asks and tell the user with send_to_user, in one short sentence.",
});

// The clock: starts Monday 2 March 2026, 07:59 UTC, and moves only when this program says so.
let time = Date.parse("2026-03-02T07:59:00Z");
const clock = {
	now: () => time,
	setTimer: (callback: () => void, delayMs: number) => {
		const timer = setTimeout(callback, Math.min(delayMs, 20));
		return () => clearTimeout(timer);
	},
};
const at = (iso: string) => {
	time = Date.parse(iso);
	console.log(`-- clock ${iso}`);
};

// Next to this example, so it can be read after the run; each run starts afresh.
const storage = join(import.meta.dirname, "..", ".data");
await rm(storage, { recursive: true, force: true });
await mkdir(storage, { recursive: true });
const config: GbotConfig = {
	agent,
	storage,
	http: { listen: "127.0.0.1:0" },
	routines: [
		{
			name: "briefing",
			cron: "0 8 * * 1-5", // 08:00 on weekdays
			timezone: "UTC",
			prompt: "Give the user a one-line morning briefing.",
			catchUp: "latest",
		},
	],
};

let gbot: Gbot | undefined;
let heardCount = 0;
async function serve(): Promise<Gbot> {
	const server = await startGbot(resolveConfig(config, storage), { models, ...clock });
	server.router.subscribe((event) => {
		if (event.type !== "message") return;
		heardCount++;
		console.log(`user hears: ${event.text}`);
	});
	gbot = server;
	return server;
}
/** Wait until the user has heard `count` messages in all. */
async function heard(count: number): Promise<void> {
	const deadline = Date.now() + 60_000;
	while (heardCount < count && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
}

try {
	let server = await serve();
	const list = async () =>
		(await server.routines.list())
			.map((routine) => `${routine.name} (${routine.source}) next ${routine.next}`)
			.join(", ");
	console.log(`routines: ${await list()}`);

	// The owner asks for a reminder; the agent schedules it.
	const id = server.router.accept({ channel: "demo", text: "Remind me to stretch at 10:30 UTC today." });
	await server.router.wait(id);
	console.log(`routines: ${await list()}`);

	at("2026-03-02T08:00:05Z"); // the briefing is due
	await heard(1);
	at("2026-03-02T10:30:05Z"); // the reminder is due
	await heard(2);

	// The server is down from Monday noon until Wednesday 09:00: Tuesday's and Wednesday's briefings are missed.
	await server.close();
	gbot = undefined;
	console.log("server stopped");
	at("2026-03-04T09:00:00Z");
	server = await serve();
	console.log("server started");
	await heard(3);
	console.log(`routines: ${await list()}`);
} finally {
	await gbot?.close();
	console.log(`storage: ${join(storage, "assistant.sqlite")}`);
}
