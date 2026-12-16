// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Context management, offline. The agent fetches a 600-line log: the model sees only its start and end, finds the
// error with output_read, and answers. Then the owner tells it about the servers, one long message at a time, until
// the context passes the compaction threshold: older turns are summarized and the latest stay word for word, while
// the full history stays in storage. The model is scripted unless ANTHROPIC_API_KEY is set; live, the threshold is set
// to about 8000 tokens of the model's window so a short run reaches it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { anthropicModels, resolveConfig, startGbot } from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
type Message = { role: string; content?: unknown };
type Context = { messages: readonly Message[] };

function textOf(message: Message | undefined): string {
	if (message === undefined) return "";
	if (typeof message.content === "string") return message.content;
	return Array.isArray(message.content)
		? message.content.map((block: { text?: string }) => block.text ?? "").join("")
		: "";
}

// Offline: a model with an 8000-token window, and a summarizer. The model calls fetch_logs, then output_read with a
// pattern, then answers from what it read; every other input it acknowledges.
function scripted() {
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: "faux-1", contextWindow: 8000 },
			{ id: "faux-summary", contextWindow: 100_000 },
		],
	});
	const respond = (context: Context) => {
		const system = context.messages.find((message) => message.role === "system");
		if (textOf(system).startsWith("You summarize")) {
			return fauxAssistantMessage(
				"## Goals\nKeep the web servers healthy.\n## Facts to keep\n- web-3 logged: upstream payments.internal timed out (order 88213).\n- web-1 to web-4 are in racks A to D.",
			);
		}
		const last = context.messages.findLast((message) => message.role !== "system");
		const text = textOf(last);
		if (last?.role === "user" && text.includes("errors")) {
			return fauxAssistantMessage(fauxToolCall("fetch_logs", {}), { stopReason: "toolUse" });
		}
		const id = /saved as (o[0-9a-f]{12})/.exec(text)?.[1];
		if (id !== undefined) {
			return fauxAssistantMessage(fauxToolCall("output_read", { id, grep: "ERROR" }), { stopReason: "toolUse" });
		}
		if (last?.role === "toolResult") return fauxAssistantMessage(`One error: ${text.split("\n")[0]}`);
		if (text.includes("Which rack")) {
			const summary = context.messages.some((message) => textOf(message).includes("racks A to D"));
			return fauxAssistantMessage(summary ? "web-3 is in rack C; it logged the payments timeout." : "I don't know.");
		}
		return fauxAssistantMessage("Noted.");
	};
	faux.setResponses(Array.from({ length: 100 }, () => respond));
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const storage = await mkdtemp(join(tmpdir(), "gbot-context-"));
const model = process.env.GBOT_MODEL ?? "claude-haiku-5-5";
// Live: start compacting at about 8000 tokens, whatever the window, so the run stays short and cheap.
const window = live ? (anthropicModels().getModel("anthropic", model)?.contextWindow ?? 200_000) : 8000;
const gbot = await startGbot(
	resolveConfig(
		{
			agent,
			model: live ? { provider: "anthropic", modelId: model } : { provider: "faux", modelId: "faux-1" },
			storage,
			http: { listen: "127.0.0.1:0" },
			router: { batchMs: 0 },
			memory: false,
			compaction: live
				? { at: Math.min(0.5, 8000 / window), keepTurns: 4, keepRecentTokens: 2000 }
				: {
						at: 0.5,
						keepTurns: 4,
						keepRecentTokens: 800,
						reserveTokens: 1000,
						model: { provider: "faux", modelId: "faux-summary" },
					},
		},
		join(import.meta.dirname, ".."),
	),
	{
		...(live ? {} : { models: scripted() }),
		onLog: (line) => {
			if (line.startsWith("compaction:")) console.log(line.replace(/ as o[0-9a-f]{12}/, " as <id>"));
		},
	},
);

try {
	const ask = async (text: string) => {
		const id = gbot.router.accept({ channel: "http", text });
		return ((await gbot.router.wait(id)) as { text: string }).text;
	};
	console.log(`agent: ${await ask("Check today's web server logs for errors.")}`);

	// The owner describes the servers: each message is long, so the context grows fast.
	const racks = ["A", "B", "C", "D"];
	for (let turn = 1; turn <= 16; turn++) {
		const server = ((turn - 1) % 4) + 1;
		const note =
			`Note ${turn}: web-${server} is in rack ${racks[server - 1]}. ` +
			`It runs nginx and the orders API, has 32 GB of memory, and is patched on Tuesdays. `.repeat(12);
		await ask(`${note}Just say "Noted."`);
	}
	// A background compaction is placed at the next turn boundary; give it a few turns.
	let view = await gbot.host.root.context(BACKGROUND_CONTEXT);
	for (let extra = 0; view.head === undefined && extra < 5; extra++) {
		await ask('One more: all four servers use the same load balancer. Just say "Noted."');
		view = await gbot.host.root.context(BACKGROUND_CONTEXT);
	}
	const seen = view.messages.map(textOf).join("\n");
	console.log(`compacted: ${view.head !== undefined}`);
	console.log(`the model sees a summary: ${seen.includes("<summary>")}`);
	console.log(`the model sees note 1 word for word: ${seen.includes("Note 1: web-1")}`);
	console.log(`the model sees note 16 word for word: ${seen.includes("Note 16: web-4")}`);
	const history = await gbot.host.root.entries({ order: "ascending" }, 1000, undefined, BACKGROUND_CONTEXT);
	console.log(`storage keeps note 1: ${JSON.stringify(history.items).includes("Note 1: web-1")}`);
	console.log(`agent: ${await ask("Which rack is web-3 in, and what did it log?")}`);
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
