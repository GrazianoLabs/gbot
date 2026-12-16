// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Telegram without a webhook, offline: with `telegram.polling`, the server asks the Bot API for updates
// (`getUpdates`) instead of waiting for Telegram to post them, so it needs no public URL, tunnel or secret. This
// program plays the Bot API: it holds two updates (the owner's message and a stranger's), prints each call the server
// makes, and shows the server confirming both by asking from the next update. The model is an echo, unless
// ANTHROPIC_API_KEY is set. For real: the same config with your bot's token in TELEGRAM_BOT_TOKEN (see the manual's
// "Telegram without a webhook").
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { defineAgent } from "@gbot/sdk";
import { echoModels, resolveConfig, startGbot } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const owner = 1001;
const agent = defineAgent({
	name: "pocket-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions: "You are a personal assistant the owner reaches on Telegram. Answer in a short chat message.",
});

// The fake Bot API. getUpdates gives the updates from `offset` on, after a short wait, as Telegram's long poll does.
const waiting = [
	{
		update_id: 500,
		message: { message_id: 1, from: { id: owner }, chat: { id: owner, type: "private" }, text: "Hi!" },
	},
	{ update_id: 501, message: { message_id: 2, from: { id: 666 }, chat: { id: 666, type: "private" }, text: "Psst" } },
];
let sent = 0;
let confirmed = false;
const telegram = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const method = (request.url ?? "").split("/").pop();
		const call = JSON.parse(body) as { offset?: number; chat_id?: number; text?: string };
		let result: unknown = true;
		if (method === "getUpdates") {
			const offset = call.offset ?? 0;
			if (offset > 501 && !confirmed) {
				confirmed = true;
				console.log(`telegram: getUpdates from ${offset}: both updates confirmed`);
			} else if (offset <= 501) console.log(`telegram: getUpdates from ${call.offset ?? "the oldest"}`);
			result = waiting.filter((update) => update.update_id >= offset);
		} else if (method === "sendMessage") {
			sent++;
			console.log(`telegram: sendMessage to chat ${call.chat_id}: ${JSON.stringify(call.text)}`);
		} else console.log(`telegram: ${method}`);
		setTimeout(
			() => response.writeHead(200).end(JSON.stringify({ ok: true, result })),
			method === "getUpdates" ? 50 : 0,
		);
	});
});
await new Promise<void>((done) => telegram.listen(0, "127.0.0.1", done));

const storage = join(import.meta.dirname, "..", ".data");
await rm(storage, { recursive: true, force: true });
await mkdir(storage, { recursive: true });
const echo = echoModels();
const gbot = await startGbot(
	resolveConfig({
		agent,
		...(live
			? { model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" } }
			: { model: echo.model }),
		storage,
		http: { listen: "127.0.0.1:0" },
		router: { batchMs: 0 },
		// No webhookUrl and no secret: the server polls.
		telegram: { botToken: "123456:fake-token", owners: [owner], polling: true },
	}),
	{
		...(live ? {} : { models: echo.models }),
		// The fake answers at once; Telegram's own long poll waits up to 30 seconds.
		telegram: { apiBase: `http://127.0.0.1:${(telegram.address() as AddressInfo).port}`, pollSeconds: 0 },
		onLog: (line) => console.log(line),
	},
);

try {
	const deadline = Date.now() + 60_000;
	while ((sent < 1 || !confirmed) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	console.log(`messages sent: ${sent}`);
} finally {
	await gbot.close();
	telegram.close();
}
