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
	commandArgument,
	commandAt,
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

/**
 * A model that, for each message, calls publish once per text in `posts` (in one turn, so they wait together), then
 * answers with the tools' results.
 */
function postingModels(rounds: readonly (readonly string[])[]) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses(
		rounds.flatMap((posts, round) => [
			fauxAssistantMessage(
				posts.map((text, index) =>
					fauxToolCall(
						"publish",
						{ text, approval_reason: "You asked for a post." },
						{ id: `call-${round}-${index}` },
					),
				),
				{ stopReason: "toolUse" },
			),
			(context) => {
				const results = context.messages
					.slice(-posts.length)
					.map((message) =>
						((message as { content?: { text?: string }[] }).content ?? []).map((b) => b.text ?? "").join(""),
					);
				return fauxAssistantMessage(`tools said: ${results.join(" | ")}`);
			},
		]),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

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
			const result = request.url?.endsWith("/sendMessage") ? { message_id: 70 + calls.length } : true;
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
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

	/** The message ID the fake Bot API gave the first sendMessage. */
	const sentId = () => 71 + apis.calls.findIndex((call) => call.path.endsWith("/sendMessage"));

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
				[
					{ text: "For this task", callback_data: `gbot:task:${request.code}` },
					{ text: "Always allow", callback_data: `gbot:always:${request.code}` },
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
						message: { message_id: sentId(), chat: { id: OWNER_TG }, text: asked.text },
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
		expect(edited).toMatchObject({ chat_id: OWNER_TG, message_id: sentId() });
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

	it("always allows a tool: waiting calls of it are approved, later ones run without asking, until revoked", async () => {
		await start({}, new MemoryStorage(), postingModels([["one", "two"], ["three"], ["four"]]));
		const first = gbot!.router.accept({ channel: "http", text: "Post one and two" });
		await until(
			async () => (await gbot!.approvals.list()).filter((r) => r.status === "pending").length === 2,
			"two requests",
		);
		const [a, b] = await gbot!.approvals.list();
		const always = await api(`/v1/approvals/${a!.code}`, { method: "POST", body: '{"decision":"always"}' });
		expect(always.status).toBe(200);
		expect(await always.json()).toMatchObject({ status: "approved", always: true, also: [b!.code] });
		expect(await gbot!.router.wait(first)).toMatchObject({ status: "done" });
		expect(published.sort()).toEqual(["one", "two"]);
		const listed = (await (await api("/v1/approvals")).json()) as {
			alwaysAllowed: { tool: string; by: string; code: string }[];
		};
		expect(listed.alwaysAllowed).toEqual([expect.objectContaining({ tool: "publish", by: "api", code: a!.code })]);

		// The next call runs at once, recorded as approved without asking.
		const second = gbot!.router.accept({ channel: "http", text: "Post three" });
		expect(await gbot!.router.wait(second)).toMatchObject({ status: "done", text: "tools said: Published." });
		expect(published).toContain("three");
		expect((await gbot!.approvals.list())[0]).toMatchObject({
			tool: "publish",
			status: "approved",
			decidedBy: "always",
		});

		// Revoked, the tool asks again.
		expect((await api("/v1/approvals/always/nothing", { method: "DELETE" })).status).toBe(404);
		const revoked = await api("/v1/approvals/always/publish", { method: "DELETE" });
		expect(await revoked.json()).toEqual({ revoked: ["publish"] });
		const third = gbot!.router.accept({ channel: "http", text: "Post four" });
		const request = await pending();
		expect(request.args).toEqual({ text: "four" });
		await gbot!.approvals.decide(request.code, "deny", "api");
		expect(await gbot!.router.wait(third)).toMatchObject({ status: "done" });
		expect(published).not.toContain("four");
	});

	it("never always allows a tool that asks always", async () => {
		const careful = defineAgent({
			name: "careful",
			model: { provider: "faux", modelId: "faux-1" },
			tools: [requireApproval(publish, { alwaysAsk: true })],
		});
		await start({ agent: careful, telegram: { botToken: BOT_TOKEN, owners: [OWNER_TG], webhookSecret: TG_SECRET } });
		const id = gbot!.router.accept({ channel: "http", text: "Post hello world" });
		const request = await pending();
		expect(request.alwaysAsk).toBe(true);
		const refused = await api(`/v1/approvals/${request.code}`, { method: "POST", body: '{"decision":"always"}' });
		expect(refused.status).toBe(409);
		expect(((await refused.json()) as { error: string }).error).toMatch(/asks before every call/);
		await until(() => apis.calls.some((call) => call.path.endsWith("/sendMessage")), "the Telegram request");
		const asked = apis.calls.find((call) => call.path.endsWith("/sendMessage"))!.body;
		expect(JSON.stringify(asked.reply_markup)).not.toContain("gbot:always");
		await gbot!.approvals.decide(request.code, "approve", "api");
		expect(await gbot!.router.wait(id)).toMatchObject({ status: "done" });
		expect(await gbot!.approvals.alwaysAllowed()).toEqual([]);
	});

	it("shows on Telegram the outcome of a request decided elsewhere", async () => {
		await start({ telegram: { botToken: BOT_TOKEN, owners: [OWNER_TG], webhookSecret: TG_SECRET } });
		const id = gbot!.router.accept({ channel: "http", text: "Post hello world" });
		const request = await pending();
		await until(() => apis.calls.some((call) => call.path.endsWith("/sendMessage")), "the Telegram request");
		await gbot!.approvals.decide(request.code, "approve", "api");
		await gbot!.router.wait(id);
		await until(() => apis.calls.some((call) => call.path.endsWith("/editMessageText")), "the edit");
		const edited = apis.calls.find((call) => call.path.endsWith("/editMessageText"))!.body;
		expect(edited.chat_id).toBe(OWNER_TG);
		expect(edited.text).toMatch(/Approved on the dashboard or in the terminal\.$/);
	});

	it("takes a tap on Always allow from the owner on Telegram", async () => {
		await start({ telegram: { botToken: BOT_TOKEN, owners: [OWNER_TG], webhookSecret: TG_SECRET } });
		const id = gbot!.router.accept({ channel: "http", text: "Post hello world" });
		const request = await pending();
		await until(() => apis.calls.some((call) => call.path.endsWith("/sendMessage")), "the Telegram request");
		const tapped = await fetch(`${gbot!.api.url}/v1/telegram/webhook`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": TG_SECRET },
			body: JSON.stringify({
				update_id: 8,
				callback_query: {
					id: "q2",
					from: { id: OWNER_TG },
					data: `gbot:always:${request.code}`,
					message: { message_id: sentId(), chat: { id: OWNER_TG }, text: "poster asks to run publish." },
				},
			}),
		});
		expect(tapped.status).toBe(200);
		expect(await gbot!.router.wait(id)).toMatchObject({ status: "done", text: "tool said: Published." });
		expect(await gbot!.approvals.alwaysAllowed()).toEqual([
			expect.objectContaining({ tool: "publish", by: "telegram" }),
		]);
		const edited = apis.calls.find((call) => call.path.endsWith("/editMessageText"))!.body;
		expect(edited.text).toContain("publish is always allowed from now on");
	});

	it("allows a tool for this task: later calls in the same task run without asking, a new message asks again", async () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		const call = (text: string, id: string) =>
			fauxAssistantMessage(fauxToolCall("publish", { text, approval_reason: "Asked." }, { id }), {
				stopReason: "toolUse",
			});
		faux.setResponses([
			call("a", "c1"),
			call("b", "c2"),
			fauxAssistantMessage("Both."),
			call("c", "c3"),
			fauxAssistantMessage("C."),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		await start({}, new MemoryStorage(), models);
		const first = gbot!.router.accept({ channel: "http", text: "Post a, then b" });
		const asked = await pending();
		expect(asked.turn).toMatch(/#/);
		const scoped = await api(`/v1/approvals/${asked.code}`, { method: "POST", body: '{"decision":"task"}' });
		expect(await scoped.json()).toMatchObject({ status: "approved", task: true });
		expect(await gbot!.router.wait(first)).toMatchObject({ status: "done", text: "Both." });
		expect(published).toEqual(["a", "b"]);
		expect((await gbot!.approvals.list())[0]).toMatchObject({ args: { text: "b" }, decidedBy: "task" });
		// Not a lasting rule.
		expect(await gbot!.approvals.alwaysAllowed()).toEqual([]);

		const second = gbot!.router.accept({ channel: "http", text: "Post c" });
		const again = await pending();
		expect(again.args).toEqual({ text: "c" });
		await gbot!.approvals.decide(again.code, "approve", "api");
		expect(await gbot!.router.wait(second)).toMatchObject({ status: "done" });
		expect(published).toEqual(["a", "b", "c"]);
	});

	it("reviews the commands of a tool that runs them: read-only runs, harmful is refused, the rest asks", async () => {
		const ran: string[] = [];
		const exec = requireApproval(
			defineTool({
				name: "exec",
				description: "Run a command on the pod.",
				parameters: Type.Object({ id: Type.String(), body: Type.Object({ command: Type.Array(Type.String()) }) }),
				execute: async ({ body }) => {
					ran.push(body.command.join(" "));
					return { output: [{ type: "text", text: "ran" }] };
				},
			}),
		);
		const podAgent = defineAgent({ name: "pod", model: { provider: "faux", modelId: "faux-1" }, tools: [exec] });
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		const run = (script: string, id: string) =>
			fauxAssistantMessage(
				fauxToolCall(
					"exec",
					{ id: "p1", body: { command: ["sh", "-c", script] }, approval_reason: "Check." },
					{ id },
				),
				{ stopReason: "toolUse" },
			);
		const answer = (context: { messages: unknown[] }) => {
			const last = context.messages.at(-1) as { content?: { text?: string }[] };
			return fauxAssistantMessage(last.content?.map((block) => block.text ?? "").join("") ?? "");
		};
		faux.setResponses([
			run("ls -la /workspace | head -5", "r1"),
			answer,
			run("rm -rf /", "r2"),
			answer,
			run("touch /workspace/x", "r3"),
			answer,
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		await start({ agent: podAgent, approvals: { commands: { exec: "body.command" } } }, new MemoryStorage(), models);
		expect(gbot!.approvals.commandTools).toEqual({ exec: "body.command" });

		const readOnly = gbot!.router.accept({ channel: "http", text: "What is there?" });
		expect(await gbot!.router.wait(readOnly)).toMatchObject({ status: "done", text: "ran" });
		expect((await gbot!.approvals.list())[0]).toMatchObject({ status: "approved", decidedBy: "review" });

		const harmful = gbot!.router.accept({ channel: "http", text: "Clean up" });
		expect(((await gbot!.router.wait(harmful)) as { text: string }).text).toContain(
			"The reviewer blocked this exec command",
		);

		// No reviewer model in this test, so the owner is asked.
		const writes = gbot!.router.accept({ channel: "http", text: "Make a file" });
		const request = await pending();
		expect(request.reason).toContain("Reviewer:");
		await gbot!.approvals.decide(request.code, "approve", "api");
		await gbot!.router.wait(writes);
		expect(ran).toEqual(["sh -c ls -la /workspace | head -5", "sh -c touch /workspace/x"]);
	});

	it("finds the command of a tool by its arguments", () => {
		expect(commandArgument({ type: "object", properties: { command: { type: "string" } } })).toBe("command");
		expect(
			commandArgument({
				type: "object",
				properties: {
					id: { type: "string" },
					body: { type: "object", properties: { command: { type: "array", items: { type: "string" } } } },
				},
			}),
		).toBe("body.command");
		expect(commandArgument({ type: "object", properties: { text: { type: "string" } } })).toBeUndefined();
		expect(commandAt({ body: { command: ["sh", "-c", "du -sh *"] } }, "body.command")).toBe("du -sh *");
		expect(commandAt({ command: ["ls", "-l", "my dir"] }, "command")).toBe("ls -l 'my dir'");
		expect(commandAt({ command: "ps aux" }, "command")).toBe("ps aux");
		expect(commandAt({ command: 3 }, "command")).toBeUndefined();
	});

	it("reads answers from text", () => {
		expect(approvalAnswer("task K7Q2")).toEqual({ code: "K7Q2", decision: "task" });
		expect(approvalAnswer("always K7Q2")).toEqual({ code: "K7Q2", decision: "always" });
		expect(approvalAnswer("Always", "Re: Approval needed [AB23]: x")).toEqual({ code: "AB23", decision: "always" });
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
