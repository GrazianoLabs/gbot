// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The Telegram channel end to end, offline: this program plays both Telegram's Bot API (a fake that prints each
// message the bot sends) and the owner (it posts updates to the server's webhook, the way Telegram does).
// The agent is the example's own, with an echo model unless ANTHROPIC_API_KEY is set.
// To run it for real, see gbot.config.ts and the manual's "Telegram" section.
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { echoModels, resolveConfig, startGbot } from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const owner = 1001;
const secret = "example-telegram-secret-0123";

// The fake Bot API: print each call the server makes.
let sent = 0;
const telegram = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const method = (request.url ?? "").split("/").pop();
		const call = JSON.parse(body) as { chat_id?: number; text?: string; reply_parameters?: { message_id: number } };
		const replyTo = call.reply_parameters ? ` (reply to message ${call.reply_parameters.message_id})` : "";
		console.log(`telegram: ${method} to chat ${call.chat_id}${replyTo}: ${JSON.stringify(call.text)}`);
		if (method === "sendMessage") sent++;
		response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"result":true}');
	});
});
await new Promise<void>((done) => telegram.listen(0, "127.0.0.1", done));

// The storage is .data next to the example: emptied at each start, kept after, to look at.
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
		telegram: { botToken: "123456:fake-token", owners: [owner], webhookSecret: secret },
	}),
	{
		...(live ? {} : { models: echo.models }),
		telegram: { apiBase: `http://127.0.0.1:${(telegram.address() as AddressInfo).port}` },
		onLog: (line) => console.log(line),
	},
);

/** Post one update to the webhook the way Telegram does: JSON, with the secret in a header. */
async function update(updateId: number, from: number, text: string, header = secret): Promise<number> {
	const response = await fetch(`${gbot.api.url}/v1/telegram/webhook`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": header },
		body: JSON.stringify({
			update_id: updateId,
			message: { message_id: updateId * 10, from: { id: from }, chat: { id: from, type: "private" }, text },
		}),
	});
	return response.status;
}

try {
	console.log(`webhook ${await update(1, owner, "What is gbot?")}: the owner's message`);
	console.log(`webhook ${await update(1, owner, "What is gbot?")}: Telegram delivers it again`);
	console.log(`webhook ${await update(2, 666, "Hi bot")}: a stranger`);
	console.log(`webhook ${await update(3, owner, "Hi", "wrong-secret-0123456789")}: no secret, not Telegram`);
	const deadline = Date.now() + 60_000;
	while (sent < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	await new Promise((resolve) => setTimeout(resolve, 300));
	console.log(`messages sent: ${sent}`);
} finally {
	await gbot.close();
	telegram.close();
}
console.log(`storage: ${join(storage, `${agent.name}.sqlite`)}`);
