// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Chats: the owner opens a chat beside the agent's main conversation. In the main chat the agent saves a note (the
// office door code); in a new chat about a trip, its context holds only the trip, yet it finds the note, because memory
// is shared by every chat. The program then lists the chats and reads each one's transcript, as `gbot attach` (/new,
// /chats) and the dashboard's chat menu do, and deletes the trip chat (DELETE /v1/chats/:id, /delete in gbot attach):
// its conversation leaves the storage, while the note stays in memory. With --stay the server keeps running instead:
// open the printed dashboard to switch between the two chats, or delete one.
//
// With ANTHROPIC_API_KEY set, Claude (Haiku 5.5 unless GBOT_MODEL names another) answers; otherwise a faux model
// scripted to save the note, search for it, and say how many messages each context holds.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { resolveConfig, startGbot } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const stay = process.argv.includes("--stay");
const token = process.env.GBOT_TOKEN ?? "chats-example-token-0123";

const agent = defineAgent({
	name: "assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are a helpful assistant. Save facts the owner asks you to keep with note_save, and look them up with " +
		"memory_search when asked. Answer in one or two sentences.",
});

/** How many of the owner's messages a request's context holds: one context per chat. */
type Context = { messages: { role: string; content: unknown }[] };
const inputs = (context: Context) => context.messages.filter((message) => message.role === "user").length;
const lastResult = (context: Context) => JSON.stringify(context.messages.at(-1)?.content ?? "");

const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
} else {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		// Main chat: save the note.
		fauxAssistantMessage(
			fauxToolCall("note_save", { title: "Office door code", text: "The office door code is 4512." }),
			{ stopReason: "toolUse" },
		),
		(context) => fauxAssistantMessage(`Saved it. (${inputs(context)} message in this chat's context)`),
		// New chat: the trip.
		(context) =>
			fauxAssistantMessage(`Rome in May is a fine plan. (${inputs(context)} message in this chat's context)`),
		// Same chat: the note, from memory.
		fauxAssistantMessage(fauxToolCall("memory_search", { query: "door code" }), { stopReason: "toolUse" }),
		(context) =>
			fauxAssistantMessage(
				`${/4512/.test(lastResult(context)) ? "The office door code is 4512." : "I have no note of it."} ` +
					`(${inputs(context)} messages in this chat's context)`,
			),
	]);
	models.setProvider(faux.provider);
}

const storage = await mkdtemp(join(tmpdir(), "gbot-chats-example-"));
const gbot = await startGbot(
	resolveConfig({
		agent,
		model: live
			? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
			: { provider: "faux", modelId: "faux-1" },
		storage,
		http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:0", token },
		router: { batchMs: 0 },
		helpers: false,
	}),
	{ models },
);
console.log(`model: ${live ? (process.env.GBOT_MODEL ?? "claude-haiku-5-5") : "faux, scripted"}`);

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
	const response = await fetch(`${gbot.api.url}${path}`, {
		method,
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
	return (await response.json()) as T;
}
const say = async (text: string, chat?: string) => {
	const answer = await call<{ text: string }>("POST", "/v1/messages", { text, wait: true, ...(chat ? { chat } : {}) });
	console.log(`${chat === undefined ? "main" : "trip"} > ${text}\n  ${answer.text}`);
};

try {
	await say("Please save a note: the office door code is 4512.");

	const chat = await call<{ id: string; title: string }>("POST", "/v1/chats", {});
	console.log(`\nnew chat: ${chat.id} (${chat.title})`);
	await say("Let's plan a trip to Rome in May.", chat.id);
	await say("Before I go: what is the office door code?", chat.id);

	const { chats } = await call<{ chats: { id: string; title: string; main: boolean }[] }>("GET", "/v1/chats");
	console.log("\nchats:");
	for (const one of chats) console.log(`  ${one.id}: ${one.title}${one.main ? " (main)" : ""}`);
	for (const one of chats) {
		const query = one.main ? "" : `?chat=${one.id}`;
		const { items } = await call<{ items: { role: string }[] }>("GET", `/v1/transcript${query}`);
		console.log(`transcript ${one.main ? "main" : one.id}: ${items.map((item) => item.role).join(", ")}`);
	}
	if (stay) {
		console.log(`\ndashboard: ${gbot.api.url}/dashboard#token=${token}`);
		console.log(`attach: gbot attach --url ${gbot.api.url} --token ${token} --chat ${chat.id}`);
		console.log("Ctrl+C stops the server.");
		await new Promise<void>((done) => process.once("SIGINT", () => done()));
	} else {
		const { deleted } = await call<{ deleted: { erased: boolean; entries?: number } }>(
			"DELETE",
			`/v1/chats/${chat.id}`,
		);
		console.log(`\ndeleted chat ${chat.id}: ${deleted.erased ? `${deleted.entries} entries removed` : "kept rows"}`);
		const left = await call<{ chats: { title: string }[] }>("GET", "/v1/chats");
		console.log(`chats now: ${left.chats.map((one) => one.title).join(", ")}`);
	}
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
