// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { echoModels, type Gbot, type GbotConfig, resolveConfig, startGbot } from "../src/index.ts";

const agent = defineAgent({ name: "courier", model: { provider: "faux", modelId: "faux-1" } });
const SECRET = "inbound-secret-0123456789";
const OWNER = "marco@example.com";

interface Call {
	path: string;
	body: Record<string, unknown>;
	status: number;
}

/** SendGrid and the Bot API in one fake that fails the first `failures` calls with 500. */
async function flakyApis(): Promise<{ server: Server; base: string; calls: Call[]; failures: { left: number } }> {
	const calls: Call[] = [];
	const failures = { left: 0 };
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => {
			body += chunk.toString();
		});
		request.on("end", () => {
			const status = failures.left > 0 ? 500 : 200;
			if (failures.left > 0) failures.left--;
			calls.push({ path: request.url ?? "", body: JSON.parse(body) as Record<string, unknown>, status });
			response
				.writeHead(status, { "content-type": "application/json" })
				.end(status === 200 ? '{"ok":true}' : "down");
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, failures };
}

function email(id: string): FormData {
	const form = new FormData();
	for (const [name, value] of Object.entries({
		from: `Marco <${OWNER}>`,
		to: "bot@agent.example.com",
		subject: "Hi",
		text: `Message ${id}`,
		headers: `Message-ID: <${id}@example.com>\n`,
		envelope: JSON.stringify({ to: ["bot@agent.example.com"], from: OWNER }),
		dkim: "{@example.com : pass}",
	})) {
		form.append(name, value);
	}
	return form;
}

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("durable delivery", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let apis: Awaited<ReturnType<typeof flakyApis>>;
	const logs: string[] = [];
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-delivery-"));
		apis = await flakyApis();
		logs.length = 0;
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		apis.server.close();
		await rm(dir, { recursive: true, force: true });
	});

	async function start(retryDelaysMs: number[], overrides: Partial<GbotConfig> = {}) {
		const echo = echoModels();
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					model: echo.model,
					storage: dir,
					http: { listen: "127.0.0.1:0", token: "api-token-0123456789" },
					router: { batchMs: 0 },
					email: { from: "bot@agent.example.com", owners: [OWNER], apiKey: "SG.test", inboundSecret: SECRET },
					...overrides,
				},
				dir,
			),
			{
				models: echo.models,
				retryDelaysMs,
				sendgrid: { apiBase: apis.base },
				telegram: { apiBase: apis.base },
				onLog: (line) => logs.push(line),
			},
		);
		return gbot;
	}

	const post = (form: FormData) =>
		fetch(`${gbot!.api.url}/v1/email/inbound/${SECRET}`, { method: "POST", body: form });
	const delivered = () => apis.calls.filter((call) => call.status === 200);

	it("provides the same trusted task ID after recovery and lets a guard stop a retry", async () => {
		const ids: string[] = [];
		const emailSettings = {
			from: "bot@agent.example.com",
			owners: [OWNER],
			apiKey: "SG.test",
			inboundSecret: SECRET,
			protectDelivery: async (id: string, _mail: unknown, send: () => Promise<void>) => {
				ids.push(id);
				if (ids.length > 1) throw Error("uncertain");
				await send();
			},
		};
		await start([500], { email: emailSettings });
		apis.failures.left = 1;
		expect((await post(email("guard"))).status).toBe(200);
		await until(() => logs.some((x) => x.includes("retrying")), "queued retry");
		await gbot!.close();
		gbot = undefined;
		await start([], { email: emailSettings });
		await until(() => ids.length === 2, "recovered task");
		expect(ids[0]).toBeTruthy();
		expect(ids[1]).toEqual(ids[0]);
		expect(apis.calls).toHaveLength(1);
	});
	it("retries a failed reply until it is sent", async () => {
		await start([30, 30, 30]);
		apis.failures.left = 2;
		expect((await post(email("a"))).status).toBe(200);
		await until(() => delivered().length === 1, "the reply");
		expect(apis.calls.map((call) => call.status)).toEqual([500, 500, 200]);
		expect(delivered()[0]!.body).toMatchObject({
			subject: "Re: Hi",
			content: [{ value: "echo: Subject: Hi\n\nMessage a" }],
		});
		expect(logs.filter((line) => line.startsWith("email: sending failed"))).toHaveLength(2);
	});

	it("sends a reply after a restart, when the process stopped while it was waiting to retry", async () => {
		await start([300]);
		apis.failures.left = 1;
		expect((await post(email("b"))).status).toBe(200);
		await until(() => apis.calls.length === 1, "the first attempt");
		await gbot!.close();
		gbot = undefined;
		expect(delivered()).toEqual([]);
		// A new process on the same storage: the stored delivery wakes up and sends.
		await start([300]);
		await until(() => delivered().length === 1, "the reply after the restart");
		expect(delivered()[0]!.body).toMatchObject({ content: [{ value: "echo: Subject: Hi\n\nMessage b" }] });
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(delivered()).toHaveLength(1);
	});

	it("gives up after the last retry and says so", async () => {
		await start([20]);
		apis.failures.left = 10;
		expect((await post(email("c"))).status).toBe(200);
		await until(() => logs.some((line) => line.startsWith("email: gave up")), "giving up");
		expect(apis.calls).toHaveLength(2);
		expect(logs).toContain("email: gave up after 2 attempts: SendGrid answered 500: down");
	});

	it("answers two quick Telegram messages once, as a reply to the first", async () => {
		await start([30], {
			email: undefined,
			router: { batchMs: 150 },
			telegram: { botToken: "123:abc", owners: [42], webhookSecret: "telegram-secret-0123456789" },
		});
		const update = (id: number, text: string) =>
			fetch(`${gbot!.api.url}/v1/telegram/webhook`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-telegram-bot-api-secret-token": "telegram-secret-0123456789",
				},
				body: JSON.stringify({
					update_id: id,
					message: { message_id: id * 10, from: { id: 42 }, chat: { id: 42, type: "private" }, text },
				}),
			});
		const [first, second] = await Promise.all([update(1, "Hello"), update(2, "are you there?")]);
		expect([first.status, second.status]).toEqual([200, 200]);
		await until(() => delivered().length === 1, "the answer");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(delivered()).toHaveLength(1);
		expect(delivered()[0]!.body).toMatchObject({
			chat_id: 42,
			text: "echo: Hello\n\nare you there?",
			reply_parameters: { message_id: 10, allow_sending_without_reply: true },
		});
	});
});
