// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	defineConfig,
	echoModels,
	type Gbot,
	type GbotConfig,
	recipients,
	resolveConfig,
	startGbot,
	VERSION,
} from "../src/index.ts";

const alpha = defineAgent({ name: "alpha", model: { provider: "faux", modelId: "faux-1" } });
const beta = defineAgent({ name: "beta", model: { provider: "faux", modelId: "faux-1" } });
const TOKEN = "api-token-0123456789";
const SECRET = "inbound-secret-0123456789";
const OWNER = "marco@example.com";

interface Call {
	path: string;
	body: Record<string, unknown>;
}

/** One fake for both SendGrid and the Telegram Bot API: it records every call. */
async function fakeApis(): Promise<{ server: Server; base: string; calls: Call[] }> {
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

const email = (to: string, id: string) => {
	const form = new FormData();
	for (const [name, value] of Object.entries({
		from: `Marco <${OWNER}>`,
		to,
		subject: "Hello",
		text: `Hello ${to}`,
		headers: `Message-ID: <${id}@example.com>\n`,
		envelope: JSON.stringify({ to: [to], from: OWNER }),
		dkim: "{@example.com : pass}",
	})) {
		form.append(name, value);
	}
	return form;
};

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("a server with several agents", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let apis: Awaited<ReturnType<typeof fakeApis>>;
	const logs: string[] = [];
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-agents-"));
		apis = await fakeApis();
		logs.length = 0;
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		apis.server.close();
		await rm(dir, { recursive: true, force: true });
	});

	const echo = echoModels();
	const config = (): GbotConfig => ({
		storage: dir,
		http: { listen: "127.0.0.1:0", token: TOKEN },
		agents: [alpha, beta].map((agent) => ({
			agent,
			model: echo.model,
			router: { batchMs: 0 },
			email: {
				from: `${agent.name}@agent.example.com`,
				owners: [OWNER],
				apiKey: "SG.test",
				inboundSecret: SECRET,
			},
			telegram: {
				botToken: `${agent.name === "alpha" ? 111 : 222}:token-${agent.name}`,
				owners: [42],
				webhookSecret: `telegram-secret-${agent.name}-0123`,
			},
		})),
	});

	async function start(overrides: Partial<GbotConfig> = {}) {
		const storages = new Map<string, MemoryStorage>();
		gbot = await startGbot(resolveConfig({ ...config(), ...overrides }, dir), {
			models: echo.models,
			storage: (name) => storages.get(name) ?? storages.set(name, new MemoryStorage()).get(name)!,
			sendgrid: { apiBase: apis.base },
			telegram: { apiBase: apis.base },
			onLog: (line) => logs.push(line),
		});
		return gbot;
	}

	const api = (path: string, init: RequestInit = {}) =>
		fetch(`${gbot!.api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...init.headers },
		});

	it("serves each agent's API under its name", async () => {
		await start();
		expect(await (await fetch(`${gbot!.api.url}/v1/health`)).json()).toEqual({
			ok: true,
			version: VERSION,
			agents: ["alpha", "beta"],
		});
		expect(await (await api("/v1/agents")).json()).toEqual({ agents: ["alpha", "beta"] });
		const answer = await api("/v1/agents/beta/messages", {
			method: "POST",
			body: JSON.stringify({ text: "Who are you?", wait: true }),
		});
		expect(await answer.json()).toMatchObject({ status: "done", text: "echo: Who are you?" });
		// Only beta heard it.
		expect((await (await api("/v1/agents/alpha/transcript")).json()) as { items: unknown[] }).toEqual({ items: [] });
		expect(((await (await api("/v1/agents/beta/transcript")).json()) as { items: unknown[] }).items).toHaveLength(2);
		// Unscoped routes need a name when there are several agents.
		const unscoped = await api("/v1/messages", { method: "POST", body: JSON.stringify({ text: "hi" }) });
		expect(unscoped.status).toBe(404);
		expect(await unscoped.json()).toEqual({
			error: "this server hosts alpha, beta: use /v1/agents/<name>/messages",
		});
		expect((await api("/v1/agents/gamma/messages")).status).toBe(404);
		expect(gbot!.agent("alpha")?.routines).toBeDefined();
	});

	it("sends each email to the agent it was addressed to, over one Inbound Parse URL", async () => {
		await start();
		const post = (form: FormData) =>
			fetch(`${gbot!.api.url}/v1/email/inbound/${SECRET}`, { method: "POST", body: form });
		expect((await post(email("beta@agent.example.com", "m1"))).status).toBe(200);
		await until(() => apis.calls.length === 1, "beta's reply");
		expect(apis.calls[0]).toMatchObject({
			path: "/v3/mail/send",
			body: {
				from: { email: "beta@agent.example.com", name: "beta" },
				subject: "Re: Hello",
				content: [{ value: "echo: Subject: Hello\n\nHello beta@agent.example.com" }],
			},
		});
		expect((await post(email("nobody@agent.example.com", "m2"))).status).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(apis.calls).toHaveLength(1);
		expect(logs).toContain("email: dropped: no agent has the address nobody@agent.example.com");
	});

	it("gives each agent's bot its own webhook path", async () => {
		await start();
		const update = await fetch(`${gbot!.api.url}/v1/telegram/alpha/webhook`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-telegram-bot-api-secret-token": "telegram-secret-alpha-0123",
			},
			body: JSON.stringify({
				update_id: 7,
				message: { message_id: 70, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Ping" },
			}),
		});
		expect(update.status).toBe(200);
		await until(() => apis.calls.length === 1, "alpha's answer");
		expect(apis.calls[0]).toMatchObject({
			path: "/bot111:token-alpha/sendMessage",
			body: { chat_id: 42, text: "echo: Ping" },
		});
		// Beta's secret does not open alpha's webhook.
		const wrong = await fetch(`${gbot!.api.url}/v1/telegram/alpha/webhook`, {
			method: "POST",
			headers: { "x-telegram-bot-api-secret-token": "telegram-secret-beta-0123" },
			body: "{}",
		});
		expect(wrong.status).toBe(401);
	});

	it("refuses configs that would mix up agents", async () => {
		const [a, b] = config().agents!;
		expect(() => defineConfig({ agent: alpha, agents: [a!] })).toThrow(/put `agent` in an agent's entry/);
		expect(() => defineConfig({ agents: [] })).toThrow(/at least one agent/);
		expect(() => defineConfig({ agents: [a!, { ...b!, agent: alpha }] })).toThrow(/two agents are named alpha/);
		expect(() => defineConfig({ agents: [a!, { ...b!, email: { ...b!.email!, from: a!.email!.from } }] })).toThrow(
			/two agents send email as alpha@agent.example.com/,
		);
		await expect(start({ agents: [a!, { ...b!, telegram: a!.telegram }] })).rejects.toThrow(
			/agents alpha and beta use the same Telegram bot/,
		);
		gbot = undefined;
		await expect(
			start({ agents: [a!, { ...b!, email: { ...b!.email!, inboundSecret: "another-secret-0123456789" } }] }),
		).rejects.toThrow(/same inboundSecret/);
		gbot = undefined;
	});

	it("reads an email's recipients", () => {
		expect(recipients({ envelope: '{"to":["A@x.com","b@x.com"]}' })).toEqual(["a@x.com", "b@x.com"]);
		expect(recipients({ to: "Bot <bot@x.com>, c@x.com", cc: "d@x.com" })).toEqual([
			"bot@x.com",
			"c@x.com",
			"d@x.com",
		]);
	});
});
