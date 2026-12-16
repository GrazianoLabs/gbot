// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A stand-in for Telegram's Bot API, for trying the Telegram channel without a bot: `node fake-telegram.ts`, then
// start the server with TELEGRAM_API_BASE=http://127.0.0.1:3026 (and any TELEGRAM_BOT_TOKEN of the form <id>:<secret>).
// It prints each call the server makes, the messages the bot sends above all, and answers as Telegram does.
// `--down <n>` answers the first n sendMessage calls 502, an outage the server retries. Lesson 10 of docs/TUTORIAL.md
// uses it.
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	options: { port: { type: "string", default: "3026" }, down: { type: "string", default: "0" } },
});
let down = Number(values.down);
let messageId = 100;

interface Call {
	readonly chat_id?: number;
	readonly message_id?: number;
	readonly callback_query_id?: string;
	readonly text?: string;
	readonly url?: string;
	readonly reply_parameters?: { message_id: number };
	readonly reply_markup?: { inline_keyboard: { text: string }[][] };
}

/** A message's buttons, as their labels. */
function buttons(call: Call): string {
	return (call.reply_markup?.inline_keyboard.flat() ?? []).map((button) => button.text).join(" | ");
}

const server = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const time = new Date().toTimeString().slice(0, 8);
		const answer = (status: number, result: unknown) =>
			response
				.writeHead(status, { "content-type": "application/json" })
				.end(JSON.stringify(status === 200 ? { ok: true, result } : { ok: false, description: result }));
		// The token is in the path: /bot<token>/<method>.
		const match = /^\/bot(\d+:[\w-]+)\/(\w+)$/.exec(request.url ?? "");
		if (request.method !== "POST" || match === null) {
			console.log(`${time} ${request.method} ${request.url}: 404, not the Bot API`);
			answer(404, "Not Found");
			return;
		}
		const [, token = "", method] = match;
		const bot = `bot ${token.replace(/^(\d+:.{3}).*/, "$1...")}`;
		const call = (body === "" ? {} : JSON.parse(body)) as Call;
		if (method === "getMe") {
			console.log(`${time} getMe, ${bot}`);
			answer(200, { id: Number(token.split(":")[0]), is_bot: true, username: "tutorial_bot" });
		} else if (method === "setWebhook") {
			console.log(`${time} setWebhook, ${bot}: ${call.url}`);
			answer(200, true);
		} else if (method === "sendMessage") {
			if (down > 0) {
				down--;
				console.log(`${time} 502: down (${down} more), the server will retry`);
				answer(502, "Bad Gateway");
				return;
			}
			messageId++;
			const replyTo = call.reply_parameters ? `, a reply to message ${call.reply_parameters.message_id}` : "";
			console.log(`${time} sendMessage, ${bot}: message ${messageId} to chat ${call.chat_id}${replyTo}`);
			for (const line of (call.text ?? "").split("\n")) console.log(`  | ${line}`);
			if (call.reply_markup) console.log(`  buttons: ${buttons(call)}`);
			answer(200, { message_id: messageId, chat: { id: call.chat_id }, text: call.text });
		} else if (method === "answerCallbackQuery") {
			// The small notice Telegram shows the user who tapped a button.
			console.log(`${time} answerCallbackQuery, ${bot}: tap ${call.callback_query_id} answered "${call.text}"`);
			answer(200, true);
		} else if (method === "editMessageReplyMarkup") {
			console.log(
				`${time} editMessageReplyMarkup, ${bot}: message ${call.message_id}, buttons now ${buttons(call)}`,
			);
			answer(200, true);
		} else {
			console.log(`${time} ${method}, ${bot}: ${body}`);
			answer(200, true);
		}
	});
});
server.listen(Number(values.port), "127.0.0.1", () => {
	console.log(`fake Telegram on http://127.0.0.1:${values.port}${down > 0 ? `, down for the first ${down}` : ""}`);
});
