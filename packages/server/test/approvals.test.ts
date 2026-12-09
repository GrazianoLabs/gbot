// Copyright (c) 2026 Graziano Labs Corp. All rights reserved.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { defineAgent, requireApproval } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type ApprovalRequest,
	approvalAnswer,
	type Gbot,
	type GbotConfig,
	resolveConfig,
	startGbot,
} from "../src/index.ts";

const API_TOKEN = "api-token-0123456789";
const BOT_TOKEN = "123456:test-bot-token";
const TG_SECRET = "telegram-secret-0123456789";
const MAIL_SECRET = "inbound-secret-0123456789";
const OWNER_TG = 4242;
const OWNER_MAIL = "marco@example.com";

/** What the gated tool did: each call that actually ran. */
let published: string[] = [];

const publish = requireApproval(
	defineTool({
		name: "publish",
		description: "Publish a post on the blog.",
		parameters: Type.Object({ text: Type.String() }),
		execute: async ({ text }) => {
			published.push(text);
			return { output: [{ type: "text", text: "Published." }] };
		},
	}),
);

const agent = defineAgent({
	name: "poster",
	model: { provider: "faux", modelId: "faux-1" },
	tools: [publish],
});

/** A model that calls publish once, then answers with the tool's result. */
function scriptedModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("publish", { text: "Hello world", approval_reason: "You asked for a post." }), {
			stopReason: "toolUse",
		}),
		(context) => {
			const last = context.messages.at(-1) as { content?: { type: string; text?: string }[] };
			return fauxAssistantMessage(`tool said: ${last.content?.map((block) => block.text ?? "").join("")}`);
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

interface Call {
	path: string;
	body: Record<string, unknown>;
}

/** A stand-in for the Telegram Bot API and SendGrid that records each call. */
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

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("approval gates", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let apis: Awaited<ReturnType<typeof fakeApis>>;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-approvals-"));
		apis = await fakeApis();
		published = [];
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		apis.server.close();
		await rm(dir, { recursive: true, force: true });
	});

	async function start(
		extra: Partial<GbotConfig> = {},
		storage: Storage | null = new MemoryStorage(),
		models = scriptedModels(),
	) {
		const config: GbotConfig = {
			agent,
			storage: dir,
			http: { listen: "127.0.0.1:0", token: API_TOKEN },
			router: { batchMs: 0 },
			...extra,
		};
		gbot = await startGbot(resolveConfig(config, dir), {
			models,
			...(storage === null ? {} : { storage }),
			telegram: { apiBase: apis.base },
			sendgrid: { apiBase: apis.base },
		});
		return gbot;
	}

	const api = (path: string, init: RequestInit = {}) =>
		fetch(`${gbot!.api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json", ...init.headers },
		});

	async function pending(): Promise<ApprovalRequest> {
		let found: ApprovalRequest | undefined;
		await until(async () => {
			found = (await gbot!.approvals.list()).find((request) => request.status === "pending");
			return found !== undefined;
		}, "the approval request");
		return found as ApprovalRequest;
	}

	it("runs the call only once the owner approves it through the API", async () => {
		await start();
		const id = gbot!.router.accept({ channel: "http", text: "Post hello world" });
		const request = await pending();
		expect(request).toMatchObject({
			agent: "poster",
			tool: "publish",
			args: { text: "Hello world" },
			reason: "You asked for a post.",
			status: "pending",
		});
		expect(request.code).toMatch(/^[A-Z0-9]{4}$/);
		expect(published).toEqual([]);
		const listed = (await (await api("/v1/approvals")).json()) as { approvals: ApprovalRequest[] };
		expect(listed.approvals.map((r) => r.code)).toEqual([request.code]);

		const bad = await api(`/v1/approvals/${request.code}`, { method: "POST", body: '{"decision":"maybe"}' });
		expect(bad.status).toBe(400);
		const approved = await api(`/v1/approvals/${request.code.toLowerCase()}`, {
			method: "POST",
			body: '{"decision":"approve"}',
		});
		expect(approved.status).toBe(200);
		expect(await approved.json()).toMatchObject({ status: "approved", decidedBy: "api" });
		expect(await gbot!.router.wait(id)).toMatchObject({ id, status: "done", text: "tool said: Published." });
		expect(published).toEqual(["Hello world"]);
		// A second answer changes nothing.
		const again = await api(`/v1/approvals/${request.code}`, { method: "POST", body: '{"decision":"deny"}' });
		expect(again.status).toBe(409);
		expect((await api("/v1/approvals/ZZZZ", { method: "POST", body: '{"decision":"deny"}' })).status).toBe(404);
		expect(await gbot!.approvals.get(request.code)).toMatchObject({ status: "approved", run: "done" });
	});

	it("asks on Telegram with buttons, and a tap on Deny refuses the call", async () => {
		await start({ telegram: { botToken: BOT_TOKEN, owners: [OWNER_TG], webhookSecret: TG_SECRET } });
		const id = gbot!.router.accept({ channel: "http", text: "Post hello world" });
		const request = await pending();
		await until(() => apis.calls.some((call) => call.path.endsWith("/sendMessage")), "the Telegram request");
		const asked = apis.calls.find((call) => call.path.endsWith("/sendMessage"))!.body;
		expect(asked.chat_id).toBe(OWNER_TG);
		expect(asked.text).toContain("poster asks to run publish.");
		expect(asked.text).toContain('"text": "Hello world"');
		expect(asked.reply_markup).toEqual({
			inline_keyboard: [
				[
					{ text: "Approve", callback_data: `gbot:approve:${request.code}` },
					{ text: "Deny", callback_data: `gbot:deny:${request.code}` },
				],
			],
		});
		const tap = (from: number) =>
			fetch(`${gbot!.api.url}/v1/telegram/webhook`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": TG_SECRET },
				body: JSON.stringify({
					update_id: 7,
					callback_query: {
						id: "q1",
						from: { id: from },
						data: `gbot:deny:${request.code}`,
						message: { message_id: 55, chat: { id: OWNER_TG }, text: asked.text },
					},
				}),
			});
		expect((await tap(999)).status).toBe(200);
		expect((await gbot!.approvals.get(request.code))?.status).toBe("pending");
		expect((await tap(OWNER_TG)).status).toBe(200);
		const status = await gbot!.router.wait(id);
		expect(status).toMatchObject({ status: "done" });
		expect((status as { text: string }).text).toContain("The owner denied it");
		expect(published).toEqual([]);
		const toasts = apis.calls.filter((call) => call.path.endsWith("/answerCallbackQuery")).map((c) => c.body.text);
		expect(toasts).toEqual(["Only the owner can answer.", "Denied"]);
		const edited = apis.calls.find((call) => call.path.endsWith("/editMessageText"))!.body;
		expect(edited).toMatchObject({ chat_id: OWNER_TG, message_id: 55 });
		expect(edited.text).toMatch(/Denied\.$/);
	});

	it("takes an email reply of yes under the request's subject", async () => {
		await start({
			email: {
				from: "bot@agent.example.com",
				owners: [OWNER_MAIL],
				apiKey: "SG.test",
				inboundSecret: MAIL_SECRET,
			},
		});
		const id = gbot!.router.accept({ channel: "http", text: "Post hello world" });
		const request = await pending();
		await until(() => apis.calls.some((call) => call.path === "/v3/mail/send"), "the email request");
		const mail = apis.calls.find((call) => call.path === "/v3/mail/send")!.body as {
			subject: string;
			personalizations: { to: { email: string }[] }[];
		};
		expect(mail.subject).toBe(`Approval needed [${request.code}]: publish`);
		expect(mail.personalizations[0]!.to[0]!.email).toBe(OWNER_MAIL);
		const form = new FormData();
		const fields = {
			from: `Marco <${OWNER_MAIL}>`,
			to: "bot@agent.example.com",
			subject: `Re: ${mail.subject}`,
			text: "Yes.\n\nOn Tue, Bot wrote:\n> poster asks to run publish.",
			headers: "Message-ID: <reply-1@example.com>\n",
			envelope: JSON.stringify({ to: ["bot@agent.example.com"], from: OWNER_MAIL }),
			SPF: "pass",
			dkim: "{@example.com : pass}",
		};
		for (const [name, value] of Object.entries(fields)) form.append(name, value);
		const posted = await fetch(`${gbot!.api.url}/v1/email/inbound/${MAIL_SECRET}`, { method: "POST", body: form });
		expect(posted.status).toBe(200);
		expect(await gbot!.router.wait(id)).toMatchObject({ status: "done", text: "tool said: Published." });
		expect(published).toEqual(["Hello world"]);
		expect(await gbot!.approvals.get(request.code)).toMatchObject({ status: "approved", decidedBy: "email" });
	});

	it("denies a call the owner does not answer in time", async () => {
		await start({ approvals: { timeoutMs: 300 } });
		const id = gbot!.router.accept({ channel: "http", text: "Post hello world" });
		const status = await gbot!.router.wait(id);
		expect((status as { text: string }).text).toContain("The owner did not answer in time");
		expect(published).toEqual([]);
		const [request] = await gbot!.approvals.list();
		expect(request).toMatchObject({ status: "expired", decidedBy: "timeout" });
	});

	it("keeps waiting across a restart, and runs the call once after it", async () => {
		const models = scriptedModels();
		await start({}, null, models);
		gbot!.router.accept({ channel: "http", id: "m1", text: "Post hello world" });
		const request = await pending();
		await gbot!.close();
		gbot = undefined;

		await start({}, null, models);
		expect((await gbot!.approvals.get(request.code))?.status).toBe("pending");
		expect((await gbot!.approvals.decide(request.code, "approve", "api")).ok).toBe(true);
		const [input] = await gbot!.host.pending();
		const answer = await gbot!.host.waitForSubmission(input!.submissionId, BACKGROUND_CONTEXT);
		expect(answer).toMatchObject({ status: "done", text: "tool said: Published." });
		expect(published).toEqual(["Hello world"]);
		// Still one request: the rerun found the stored one instead of asking again.
		expect(await gbot!.approvals.list()).toHaveLength(1);
	});

	it("gates tools named in the config, and refuses a marked tool where nothing can ask", async () => {
		const plain = defineAgent({
			name: "plain",
			model: { provider: "faux", modelId: "faux-1" },
			tools: [
				defineTool({
					name: "wipe",
					description: "Wipe the disk.",
					parameters: Type.Object({}),
					execute: async () => ({ output: [{ type: "text", text: "Wiped." }] }),
				}),
			],
		});
		await start({ agent: plain, approvals: { tools: ["wipe"] } });
		expect(gbot!.approvals.tools).toEqual(["wipe"]);
		const result = await publish.execute({ text: "x" }, {} as never, BACKGROUND_CONTEXT);
		expect(result.isError).toBe(true);
		expect(published).toEqual([]);
		expect(() => requireApproval(publish, { timeoutMs: -1 })).toThrow(/positive/);
	});

	it("reads answers from text", () => {
		expect(approvalAnswer("approve k7q2")).toEqual({ code: "K7Q2", decision: "approve" });
		expect(approvalAnswer("Deny K7Q2.")).toEqual({ code: "K7Q2", decision: "deny" });
		expect(approvalAnswer("yes", "Re: Approval needed [AB23]: publish")).toEqual({
			code: "AB23",
			decision: "approve",
		});
		expect(approvalAnswer("No\n\nthanks", "Re: Approval needed [AB23]: x")).toEqual({
			code: "AB23",
			decision: "deny",
		});
		expect(approvalAnswer("yes")).toBeUndefined();
		expect(approvalAnswer("yes please do it", "[AB23]")).toBeUndefined();
		expect(approvalAnswer("What is the weather?")).toBeUndefined();
	});
});
