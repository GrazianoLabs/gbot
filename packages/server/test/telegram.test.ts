// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	echoModels,
	type Gbot,
	type GbotConfig,
	resolveConfig,
	splitText,
	startGbot,
	type TelegramUpdate,
} from "../src/index.ts";

const agent = defineAgent({ name: "chatter", model: { provider: "faux", modelId: "faux-1" } });
const TOKEN = "123456:test-bot-token";
const SECRET = "telegram-secret-0123456789";
const OWNER = 4242;

interface Call {
	path: string;
	body: Record<string, unknown>;
}

/** A stand-in for the Telegram Bot API that records each call. */
async function fakeBotApi(): Promise<{ server: Server; base: string; calls: Call[] }> {
	const calls: Call[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => {
			body += chunk.toString();
		});
		request.on("end", () => {
			calls.push({ path: request.url ?? "", body: JSON.parse(body) as Record<string, unknown> });
			response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"result":true}');
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

const update = (id: number, text: string, from = OWNER, chat = { id: OWNER, type: "private" }): TelegramUpdate => ({
	update_id: id,
	message: { message_id: id * 10, from: { id: from }, chat, text },
});

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("telegram channel", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let api: Awaited<ReturnType<typeof fakeBotApi>>;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-telegram-"));
		api = await fakeBotApi();
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		api.server.close();
		await rm(dir, { recursive: true, force: true });
	});

	async function start(models = echoModels().models, telegram: Partial<NonNullable<GbotConfig["telegram"]>> = {}) {
		const config: GbotConfig = {
			agent,
			model: echoModels().model,
			storage: dir,
			http: { listen: "127.0.0.1:0", token: "api-token-0123456789" },
			router: { batchMs: 0 },
			telegram: { botToken: TOKEN, owners: [OWNER], webhookSecret: SECRET, ...telegram },
		};
		gbot = await startGbot(resolveConfig(config, dir), {
			models,
			storage: new MemoryStorage(),
			telegram: { apiBase: api.base },
		});
		return gbot;
	}

	const post = (body: unknown, secret: string | null = SECRET) =>
		fetch(`${gbot!.api.url}/v1/telegram/webhook`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(secret === null ? {} : { "x-telegram-bot-api-secret-token": secret }),
			},
			body: JSON.stringify(body),
		});

	it("answers the owner's message in the same chat, once", async () => {
		await start();
		expect((await post(update(1, "Hello bot"))).status).toBe(200);
		await until(() => api.calls.length === 1, "the answer");
		expect(api.calls[0]).toEqual({
			path: `/bot${TOKEN}/sendMessage`,
			body: {
				chat_id: OWNER,
				text: "echo: Hello bot",
				reply_parameters: { message_id: 10, allow_sending_without_reply: true },
				// Thumbs up and down, for feedback on the answer.
				reply_markup: {
					inline_keyboard: [
						[
							{ text: "👍", callback_data: "gbot:fb:1:telegram:1" },
							{ text: "👎", callback_data: "gbot:fb:0:telegram:1" },
						],
					],
				},
			},
		});
		// Telegram delivering the same update again is a repeat: no second answer.
		expect((await post(update(1, "Hello bot"))).status).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(api.calls).toHaveLength(1);
	});

	it("refuses a wrong secret and drops strangers, groups and other updates", async () => {
		await start();
		expect((await post(update(1, "hi"), "wrong-secret-0123456789")).status).toBe(401);
		expect((await post(update(1, "hi"), null)).status).toBe(401);
		expect((await post(update(2, "hi", 777, { id: 777, type: "private" }))).status).toBe(200);
		expect((await post(update(3, "hi", OWNER, { id: -100, type: "group" }))).status).toBe(200);
		expect((await post({ update_id: 4, edited_message: {} })).status).toBe(200);
		expect((await post({ nope: true })).status).toBe(400);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(api.calls).toEqual([]);
		const transcript = await fetch(`${gbot!.api.url}/v1/transcript`, {
			headers: { authorization: "Bearer api-token-0123456789" },
		});
		expect(await transcript.json()).toEqual({ items: [] });
	});

	it("sends send_to_user messages to the first owner, and registers the webhook", async () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("send_to_user", { text: "Your report is ready." }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done."),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		await start(models, { webhookUrl: "https://gbot.example.com/v1/telegram/webhook" });
		expect(api.calls[0]).toEqual({
			path: `/bot${TOKEN}/setWebhook`,
			body: {
				url: "https://gbot.example.com/v1/telegram/webhook",
				secret_token: SECRET,
				allowed_updates: ["message", "callback_query"],
			},
		});
		gbot!.router.accept({ channel: "routine", text: "Make the report.", priority: "background" });
		await until(() => api.calls.length === 2, "the notification");
		expect(api.calls[1]!.body).toEqual({ chat_id: OWNER, text: "Your report is ready." });
	});

	it("polls for updates without a webhook, confirming each and asking again after a failure", async () => {
		// A Bot API with updates waiting: getUpdates gives those from `offset` on, and fails once.
		const queued: TelegramUpdate[] = [update(7, "First"), update(8, "Second", 777, { id: 777, type: "private" })];
		const offsets: (number | undefined)[] = [];
		let failOnce = true;
		const polls = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk: Buffer) => {
				body += chunk.toString();
			});
			request.on("end", () => {
				const parsed = JSON.parse(body) as Record<string, unknown>;
				api.calls.push({ path: request.url ?? "", body: parsed });
				if (!(request.url ?? "").endsWith("/getUpdates")) {
					response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"result":true}');
					return;
				}
				if (failOnce) {
					failOnce = false;
					response.writeHead(502).end("bad gateway");
					return;
				}
				const offset = parsed.offset as number | undefined;
				offsets.push(offset);
				const result = queued.filter((one) => offset === undefined || one.update_id >= offset);
				setTimeout(() => response.writeHead(200).end(JSON.stringify({ ok: true, result })), 20);
			});
		});
		await new Promise<void>((done) => polls.listen(0, "127.0.0.1", done));
		const base = `http://127.0.0.1:${(polls.address() as AddressInfo).port}`;
		const config: GbotConfig = {
			agent,
			model: echoModels().model,
			storage: dir,
			http: { listen: "127.0.0.1:0", token: "api-token-0123456789" },
			router: { batchMs: 0 },
			telegram: { botToken: TOKEN, owners: [OWNER], polling: true },
		};
		try {
			gbot = await startGbot(resolveConfig(config, dir), {
				models: echoModels().models,
				storage: new MemoryStorage(),
				telegram: { apiBase: base, pollSeconds: 0, pollRetryMs: [10] },
			});
			const sent = () => api.calls.filter((call) => call.path.endsWith("/sendMessage"));
			await until(() => sent().length === 1, "the answer");
			expect(api.calls[0]?.path).toBe(`/bot${TOKEN}/deleteWebhook`);
			expect(sent()[0]?.body).toMatchObject({ chat_id: OWNER, text: "echo: First" });
			// Both updates are confirmed: the next poll asks from 9. The stranger's is dropped.
			await until(() => offsets.includes(9), "the confirmation");
			expect(offsets[0]).toBeUndefined();
			// No webhook in polling mode: the path is the API's, which wants its token.
			expect((await post(update(1, "hi"))).status).toBe(401);
			await gbot.close();
			gbot = undefined;
			expect(sent()).toHaveLength(1);
		} finally {
			polls.close();
		}
	});

	it("checks its settings and splits long texts", () => {
		const bad = (telegram: Partial<NonNullable<GbotConfig["telegram"]>>) =>
			start(echoModels().models, telegram).then(
				() => "started",
				(error: Error) => error.message,
			);
		return Promise.all([
			expect(bad({ botToken: "nonsense" })).resolves.toMatch(/does not look like/),
			expect(bad({ owners: [] })).resolves.toMatch(/owner's Telegram user IDs/),
			expect(bad({ webhookSecret: "short" })).resolves.toMatch(/16 to 256/),
			expect(bad({ webhookUrl: "http://gbot.example.com/x" })).resolves.toMatch(/https/),
		]).then(() => {
			expect(splitText("short")).toEqual(["short"]);
			const paragraphs = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`;
			expect(splitText(paragraphs)).toEqual(["a".repeat(3000), "b".repeat(3000)]);
			expect(splitText("x".repeat(9000)).map((part) => part.length)).toEqual([4096, 4096, 808]);
		});
	});
});
