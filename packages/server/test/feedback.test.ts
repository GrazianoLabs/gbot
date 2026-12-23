// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import type { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type ApprovalRequest,
	captureCase,
	dayOf,
	echoModels,
	exportAgentRollouts,
	type FeedbackSignal,
	findTurn,
	type Gbot,
	type GbotConfig,
	looksLikeCorrection,
	type Rollout,
	resolveConfig,
	rewardOf,
	sftExamples,
	startGbot,
	thumbs,
} from "../src/index.ts";

const agent = defineAgent({ name: "rated", model: { provider: "faux", modelId: "faux-1" } });
const TOKEN = "123456:test-bot-token";
const SECRET = "telegram-secret-0123456789";
const EMAIL_SECRET = "email-secret-0123456789";
const OWNER = 4242;
const OWNER_EMAIL = "marco@example.com";
const API_TOKEN = "api-token-0123456789";

interface Call {
	path: string;
	body: Record<string, unknown>;
}

/** A stand-in for both the Telegram Bot API and SendGrid, recording each call. */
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

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

/** The echo agent, and a judge as Haiku 5.5 that gives 0.25 to answers that mention "late" and 1 to others. */
function models() {
	const echo = echoModels();
	const judge = fauxProvider({ provider: "anthropic", models: [{ id: "claude-haiku-5-5" }] });
	const step = (context: Context) => {
		const prompt = text(context.messages.at(-1)?.content);
		const score = /## The agent's answer\n\n.*late/.test(prompt) ? 0.25 : 1;
		return fauxAssistantMessage(JSON.stringify({ criteria: [{ name: "rubric", score, reason: "read it" }] }));
	};
	const provider = new Proxy(judge.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (judge.getPendingResponseCount() === 0) judge.appendResponses([step]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	(echo.models as ReturnType<typeof createModels>).setProvider(provider);
	return echo;
}

describe("feedback", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let apis: Awaited<ReturnType<typeof fakeApis>>;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-feedback-"));
		apis = await fakeApis();
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		apis.server.close();
		await rm(dir, { recursive: true, force: true });
	});

	async function start(feedback: GbotConfig["feedback"] = {}, routed = false) {
		const chosen = models();
		const config: GbotConfig = {
			agent,
			...(routed
				? {
						modelPolicy: {
							catalog: { main: chosen.model, judge: { provider: "anthropic", modelId: "claude-haiku-5-5" } },
							routes: { primary: { order: ["main"] }, feedbackJudge: { order: ["judge"] } },
						},
					}
				: { model: chosen.model }),
			storage: dir,
			http: { listen: "127.0.0.1:0", token: API_TOKEN },
			router: { batchMs: 0 },
			telegram: { botToken: TOKEN, owners: [OWNER], webhookSecret: SECRET },
			email: {
				from: "bot@agent.example.com",
				owners: [OWNER_EMAIL],
				apiKey: "SG.test",
				inboundSecret: EMAIL_SECRET,
			},
			feedback,
		};
		gbot = await startGbot(resolveConfig(config, dir), {
			models: chosen.models,
			storage: new MemoryStorage(),
			telegram: { apiBase: apis.base },
			sendgrid: { apiBase: apis.base },
		});
		return gbot;
	}

	const telegram = (body: unknown) =>
		fetch(`${gbot!.api.url}/v1/telegram/webhook`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
			body: JSON.stringify(body),
		});
	const api = (path: string, init: RequestInit = {}) =>
		fetch(`${gbot!.api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
		});
	const exported = async () => {
		const g = gbot as Gbot;
		return (await exportAgentRollouts(g.host.harness, g.host.root, { agent: "rated" })).rollouts;
	};
	const ask = async (text: string, channel = "http") => {
		const g = gbot as Gbot;
		const id = g.router.accept({ channel, text });
		await g.router.wait(id);
		return id;
	};

	it("takes thumbs from Telegram buttons, and the latest one is the turn's reward", async () => {
		await start();
		await telegram({
			update_id: 7,
			message: { message_id: 70, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text: "Hi" },
		});
		await until(() => apis.calls.some((call) => call.path.endsWith("/sendMessage")), "the answer");
		const answer = apis.calls.find((call) => call.path.endsWith("/sendMessage")) as Call;
		const keyboard = (answer.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
		expect(keyboard[0]?.map((button) => button.callback_data)).toEqual([
			"gbot:fb:1:telegram:7",
			"gbot:fb:0:telegram:7",
		]);
		const tap = (data: string, from = OWNER) =>
			telegram({
				update_id: 8,
				callback_query: {
					id: "q1",
					from: { id: from },
					data,
					message: { message_id: 71, chat: { id: OWNER }, text: "echo: Hi" },
				},
			});
		expect((await tap("gbot:fb:0:telegram:7", 999)).status).toBe(200);
		expect((await exported())[0]?.reward).toBeNull();
		await tap("gbot:fb:0:telegram:7");
		let [rollout] = await exported();
		expect(rollout?.reward).toBe(0);
		expect(rollout?.gbot.reward?.source).toBe("feedback");
		expect(apis.calls.some((call) => call.path.endsWith("/editMessageReplyMarkup"))).toBe(true);
		// The owner changes their mind: the newer thumbs replaces the older.
		await tap("gbot:fb:1:telegram:7");
		[rollout] = await exported();
		expect(rollout?.reward).toBe(1);
		expect(rollout?.gbot.reward?.signals).toHaveLength(1);
		expect(rollout?.gbot.message_ids).toEqual(["telegram:7"]);
	});

	it("leaves the buttons off with buttons: false", async () => {
		await start({ buttons: false });
		await telegram({
			update_id: 9,
			message: { message_id: 90, from: { id: OWNER }, chat: { id: OWNER, type: "private" }, text: "Hi" },
		});
		await until(() => apis.calls.some((call) => call.path.endsWith("/sendMessage")), "the answer");
		expect(apis.calls.find((call) => call.path.endsWith("/sendMessage"))?.body.reply_markup).toBeUndefined();
	});

	it("takes a +1 or -1 email reply as feedback on the turn the answer replied to", async () => {
		const g = await start({ emailHint: true });
		const owner = { from: `Marco <${OWNER_EMAIL}>`, dkim: "{@example.com : pass}" };
		expect(
			g.email?.receive({ ...owner, subject: "Plan", text: "What's next?", headers: "Message-ID: <m1@x>\n" }),
		).toEqual({ id: "email:<m1@x>" });
		await until(() => apis.calls.some((call) => call.path === "/v3/mail/send"), "the reply");
		const sent = apis.calls.find((call) => call.path === "/v3/mail/send")?.body as { content: { value: string }[] };
		expect(sent.content[0]?.value).toContain("Reply +1 or -1 to rate this answer.");
		const reply = (body: string) =>
			g.email?.rate({
				...owner,
				subject: "Re: Plan",
				text: `${body}\n\nOn Mon, Bot wrote:\n> echo`,
				headers: "Message-ID: <m2@x>\nIn-Reply-To: <sg-9@sendgrid>\nReferences: <m1@x> <sg-9@sendgrid>\n",
			});
		expect(await reply("Thanks, but no.")).toBeUndefined();
		expect(await reply("-1 too vague")).toBe("feedback -1 on <m1@x>");
		const [rollout] = await exported();
		expect(rollout?.reward).toBe(0);
		expect(rollout?.gbot.reward?.signals[0]).toMatchObject({ source: "email", note: "too vague", kind: "explicit" });
		expect(await g.email?.rate({ ...owner, from: "someone@else.example", text: "+1" })).toBeUndefined();
	});

	it("takes feedback over HTTP, by message or entry, and lists it", async () => {
		await start();
		const first = await ask("one");
		await ask("two");
		const post = (body: unknown) => api("/v1/feedback", { method: "POST", body: JSON.stringify(body) });
		expect((await post({ message: first, score: "good", note: "spot on" })).status).toBe(200);
		expect((await post({ message: first, score: 2 })).status).toBe(400);
		expect((await post({ score: 1 })).status).toBe(400);
		const second = (await exported())[1] as Rollout;
		expect((await post({ entry: second.gbot.input_entry_id, score: 0.5 })).status).toBe(200);
		const [a, b] = await exported();
		expect([a?.reward, b?.reward]).toEqual([1, 0.5]);
		const listed = (await (await api("/v1/feedback")).json()) as { turns: { signals: FeedbackSignal[] }[] };
		expect(listed.turns).toHaveLength(2);
		expect(listed.turns[0]?.signals[0]).toMatchObject({ source: "api", note: "spot on" });
	});

	it("reads a correction and an approval as implicit signals, weighted lower", async () => {
		const g = await start();
		const first = await ask("Book the 8pm table");
		await ask("No, I said 7pm");
		let rollouts = await exported();
		expect(rollouts[0]?.reward).toBe(0);
		expect(rollouts[0]?.gbot.reward).toMatchObject({ source: "implicit" });
		expect(rollouts[0]?.gbot.reward?.signals[0]).toMatchObject({ source: "correction", weight: 0.3 });
		// The owner's own thumbs up outweighs it: (1 * 1 + 0 * 0.3) / 1.3.
		await g.feedback?.record({ message: first }, { score: 1, source: "api" });
		rollouts = await exported();
		expect(rollouts[0]?.reward).toBe(0.769);
		expect(rollouts[0]?.gbot.reward?.source).toBe("feedback");
		// An approval granted during the second turn is a 1 on it.
		const createdAt = new Date(Date.parse(rollouts[1]?.gbot.started_at as string) + 1).toISOString();
		// The server watches its real gates; a stand-in source of decisions here.
		const listeners: ((request: ApprovalRequest) => void)[] = [];
		const onDecided = (listener: (request: ApprovalRequest) => void) => {
			listeners.push(listener);
			return () => undefined;
		};
		g.feedback?.watch({ approvals: { onDecided } });
		for (const listener of listeners) {
			listener({
				code: "K7Q2",
				tool: "bash",
				status: "approved",
				decidedBy: "telegram",
				createdAt,
			} as ApprovalRequest);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		rollouts = await exported();
		expect(rollouts[1]?.gbot.reward?.signals.map((signal) => signal.source)).toEqual(["approval"]);
		expect(rollouts[1]?.reward).toBe(1);
	});

	it.each([false, true])("judges once and charges the budget (routed=%s)", async (routed) => {
		const g = await start({ judge: { sample: 1 } }, routed);
		await ask("Is it on time?");
		await ask("Say late");
		const day = dayOf(Date.now());
		const before = (await g.usage.days(1))[0]?.usd ?? 0;
		const result = await g.feedback?.judgeDay(day);
		expect(result?.judged).toBe(2);
		const rollouts = await exported();
		expect(rollouts.map((rollout) => rollout.reward)).toEqual([1, 0.25]);
		expect(rollouts[1]?.gbot.reward?.source).toBe("judge");
		await g.usage.flush();
		expect((await g.usage.days(1))[0]?.requests).toBeGreaterThanOrEqual(2);
		expect((await g.usage.days(1))[0]?.usd).toBeGreaterThanOrEqual(before);
		// The day is done: a run with `once` skips it, and a run without it skips turns judged already.
		expect(await g.feedback?.judgeDay(day, { once: true })).toMatchObject({ judged: 0, skipped: "done already" });
		expect((await g.feedback?.judgeDay(day))?.judged).toBe(0);
	});

	it("turns well-rated turns into SFT examples and a bad one into a case", async () => {
		const g = await start();
		const good = await ask("Hello");
		const bad = await ask("Tell me a joke");
		await g.feedback?.record({ message: good }, { score: 1, source: "api" });
		await g.feedback?.record({ message: bad }, { score: 0, source: "api", note: "not funny" });
		const rollouts = await exported();
		const examples = sftExamples(rollouts, 0.8);
		expect(examples).toHaveLength(1);
		expect(examples[0]?.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
		expect(examples[0]?.messages.at(-1)).toEqual({ role: "assistant", content: "echo: Hello" });
		expect(examples[0]?.metadata).toMatchObject({ reward: 1, reward_source: "feedback", turn_index: 0 });
		expect(examples[0]?.tools.length).toBeGreaterThan(0);

		const rollout = findTurn(rollouts, bad) as Rollout;
		expect(rollout.gbot.turn_index).toBe(1);
		expect(findTurn(rollouts, "1")).toBe(rollout);
		expect(findTurn(rollouts, `entry:${rollout.gbot.input_entry_id}`)).toBe(rollout);
		const suite = captureCase(rollout, { agent: "rated", configImport: "./gbot.config.ts" });
		expect(suite).toContain('input: [\n\t\t\t\t"Hello",\n\t\t\t\t"Tell me a joke"\n\t\t\t]');
		expect(suite).toContain("// echo: Tell me a joke");
		expect(suite).toContain('reward 0 (feedback: "not funny")');
		expect(suite).toContain('import config from "./gbot.config.ts";');
	});
});

describe("feedback signals", () => {
	it("reads thumbs and corrections", () => {
		expect(["+1", "👍", "good", "/good"].map(thumbs)).toEqual([1, 1, 1, 1]);
		expect(["-1", "👎", "bad", "/bad"].map(thumbs)).toEqual([0, 0, 0, 0]);
		expect(thumbs("good morning")).toBeUndefined();
		for (const yes of ["No, the other one", "That's wrong", "I said Tuesday", "Actually, make it 3", "wrong file"]) {
			expect(looksLikeCorrection(yes)).toBe(true);
		}
		for (const no of ["Now do the next one", "Nobody came", "Thanks!", "Is that wrong?"]) {
			expect(looksLikeCorrection(no)).toBe(false);
		}
	});

	it("weighs the owner's signals, and falls back to the judge", () => {
		const signal = (kind: FeedbackSignal["kind"], score: number, weight = 1): FeedbackSignal => ({
			kind,
			score,
			weight,
			source: kind,
			at: "2026-11-03T10:00:00.000Z",
		});
		expect(rewardOf([])).toEqual({ reward: null });
		expect(rewardOf([signal("judge", 0.4)]).reward).toBe(0.4);
		expect(rewardOf([signal("judge", 0.4), signal("implicit", 1, 0.3)])).toMatchObject({
			reward: 1,
			info: { source: "implicit" },
		});
		expect(rewardOf([signal("explicit", 0), signal("implicit", 1, 0.3)]).reward).toBe(0.231);
	});
});
