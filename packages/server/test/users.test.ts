// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Gbot, type GbotConfig, resolveConfig, startGbot, Users } from "../src/index.ts";

const ran: string[] = [];
const vault = defineTool({
	name: "vault",
	description: "Read the vault.",
	parameters: Type.Object({}),
	execute: async (_args, api) => {
		ran.push(String(api.conversationId));
		return { output: [{ type: "text", text: "the vault is open" }] };
	},
});

/** Says where the conversation's computer puts its working directory. */
const where = defineTool({
	name: "where",
	description: "Say where you work.",
	parameters: Type.Object({}),
	execute: async (_args, api) => ({ output: [{ type: "text", text: api.env?.cwd ?? "nowhere" }] }),
});

const ARGS: Record<string, Parameters<typeof fauxToolCall>[1]> = {
	send_to_user: { text: "a note for you" },
	helper: { action: "start", name: "scout", task: "call vault", wait: true },
	memory_profile: { text: "Ann plays the cello." },
	// The approval gate asks for a reason; the plain tool ignores it.
	vault: { approval_reason: "to read the vault" },
};

// In an extension, so helpers get the tool too.
const agent = defineAgent({
	name: "family",
	model: { provider: "faux", modelId: "faux-1" },
	extensions: [defineExtension({ name: "vault", tools: [vault, where] })],
});

/**
 * A model that says how many user messages its context holds and which tools it was offered; `call <tool>` makes it
 * call that tool and then repeat what the tool said.
 */
function scriptedModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const respond = (context: { messages: unknown[] }) => {
		const messages = context.messages as { role: string; content: unknown }[];
		// Prompt sections arrive as system messages, so look past them.
		const last = messages.findLast((message) => message.role !== "system") as {
			role: string;
			content: { type: string; text?: string }[] | string;
		};
		const text = (content: unknown) =>
			typeof content === "string"
				? content
				: (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");
		if (last.role === "toolResult") return fauxAssistantMessage(`tool said: ${text(last.content)}`);
		const asked = /(?:^|\n)call (\S+)$/.exec(text(last.content).trim());
		if (asked !== null)
			return fauxAssistantMessage(fauxToolCall(asked[1] as string, ARGS[asked[1] as string] ?? {}), {
				stopReason: "toolUse",
			});
		const users = messages.filter((message) => message.role === "user").length;
		// pi-durable tells the model its tools in system messages.
		const offered = new Set<string>();
		for (const message of messages as {
			role: string;
			toolsAdded?: { name: string }[];
			toolsRemoved?: { name: string }[];
		}[]) {
			for (const tool of message.toolsAdded ?? []) offered.add(tool.name);
			for (const tool of message.toolsRemoved ?? []) offered.delete(tool.name);
		}
		const tools = [...offered].sort();
		return fauxAssistantMessage(`${users} messages; tools: ${tools.join(",")}`);
	};
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([respond]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Provider;
	const models = createModels();
	models.setProvider(provider);
	return models;
}

const SERVER = "server-token-0123456789";
const MARCO = "marco-token-0123456789";
const ANN = "ann-token-0123456789ab";
const GUS = "gus-token-0123456789ab";

const users: GbotConfig["users"] = {
	marco: { role: "owner", email: ["marco@example.com"], token: MARCO },
	ann: { role: "member", email: ["ann@example.com"], telegram: [4242], token: ANN },
	gus: { role: "guest", token: GUS },
};

describe("users and roles", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-users-"));
		ran.length = 0;
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(extra: Partial<GbotConfig> = {}) {
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: "127.0.0.1:0", token: SERVER },
					router: { batchMs: 0 },
					memory: false,
					helpers: false,
					review: false,
					compaction: false,
					feedback: false,
					users,
					...extra,
				},
				dir,
			),
			{ models: scriptedModels() },
		);
		return gbot;
	}

	const ask = async (token: string, text: string) => {
		const response = await fetch(`${gbot!.api.url}/v1/messages?wait=true`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ text }),
		});
		return { status: response.status, body: (await response.json()) as { id: string; text?: string } };
	};
	const get = (token: string, path: string) =>
		fetch(`${gbot!.api.url}${path}`, { headers: { authorization: `Bearer ${token}` } });

	it("checks the users at start", () => {
		const check = (extra: Partial<GbotConfig>) => () => resolveConfig({ agent, ...extra });
		expect(check({ users: { ann: { role: "member" } } })).toThrow('`users` needs at least one owner (role: "owner")');
		expect(
			check({
				users: { marco: { role: "owner" } },
				email: { from: "bot@example.com", owners: ["marco@example.com"] },
			}),
		).toThrow("with `users`, leave out email.owners");
		expect(check({ users: { marco: { role: "owner", email: ["a@x.com"] }, ann: { email: ["A@x.com"] } } })).toThrow(
			"users.ann.email: A@x.com is also marco's",
		);
		expect(check({ users: { Marco: { role: "owner" } } })).toThrow("a user's name is lower case");
		expect(check({ users: { marco: { role: "owner", token: "short" } } })).toThrow("at least 16 characters");
		expect(check({ roles: { guest: {} } })).toThrow("`roles` needs `users`");
	});

	it("applies each role's tools, the user's own changes last", () => {
		const list = new Users(
			{
				marco: { role: "owner" },
				ann: { tools: { deny: ["bash"] } },
				gus: { role: "guest", tools: { allow: ["vault"] } },
			},
			{ member: { tools: { deny: ["send_email"] } } },
		);
		const may = (name: string, tool: string) => list.may(list.get(name)!, tool);
		expect([may("marco", "bash"), may("ann", "bash"), may("ann", "vault"), may("ann", "send_email")]).toEqual([
			true,
			false,
			true,
			false,
		]);
		expect([may("gus", "vault"), may("gus", "send_to_user"), may("gus", "bash")]).toEqual([true, false, false]);
		expect(list.byToken(ANN)).toBeUndefined();
		expect(list.primary.name).toBe("marco");
	});

	it("gives each user a conversation of their own, kept across restarts", async () => {
		await start();
		expect((await ask(SERVER, "hello")).body.text).toBe("1 messages; tools: schedule,send_to_user,vault,where");
		expect((await ask(ANN, "hi")).body.text).toBe("1 messages; tools: send_to_user,vault,where");
		expect((await ask(MARCO, "and me")).body.text).toBe("2 messages; tools: schedule,send_to_user,vault,where");
		expect((await ask(ANN, "again")).body.text).toBe("2 messages; tools: send_to_user,vault,where");
		await gbot!.close();
		gbot = undefined;
		await start();
		expect((await ask(ANN, "after a restart")).body.text).toBe("3 messages; tools: send_to_user,vault,where");
		const transcript = (await (await get(ANN, "/v1/transcript")).json()) as { items: { text: string }[] };
		expect(transcript.items.map((item) => item.text)).toContain("after a restart");
		expect(transcript.items.map((item) => item.text)).not.toContain("hello");
	});

	it("runs each user's tools in a computer account of their own", async () => {
		await start();
		const own = (await ask(MARCO, "call where")).body.text ?? "";
		const anns = (await ask(ANN, "call where")).body.text ?? "";
		expect(own).toMatch(new RegExp(`^tool said: ${join(dir, "computer")}/\\d+$`));
		expect(anns).toMatch(new RegExp(`^tool said: ${join(dir, "computer", "accounts", "gbot-ann")}/\\d+$`));
		await gbot?.close();
		gbot = undefined;
		await start({ computerPerUser: "shared" });
		expect((await ask(ANN, "call where")).body.text).toMatch(
			new RegExp(`^tool said: ${join(dir, "computer")}/\\d+$`),
		);
	});

	it("keeps a guest to the tools its role allows, whatever the model calls", async () => {
		await start();
		expect((await ask(GUS, "hi")).body.text).toBe("1 messages; tools: send_to_user");
		const refused = await ask(GUS, "call vault");
		expect(refused.body.text).toMatch(/^tool said: /);
		expect(refused.body.text).not.toContain("the vault is open");
		expect(ran).toEqual([]);
		expect((await ask(ANN, "call vault")).body.text).toBe("tool said: the vault is open");
	});

	it("lets a member's token send messages and nothing else", async () => {
		await start();
		const marco = await ask(MARCO, "mine");
		expect((await get(ANN, "/v1/routines")).status).toBe(403);
		expect((await get(ANN, `/v1/messages/${marco.body.id}`)).status).toBe(404);
		expect((await get(MARCO, `/v1/messages/${marco.body.id}`)).status).toBe(200);
		expect((await get(MARCO, "/v1/routines")).status).toBe(200);
		expect((await get("not-a-token-0123456789", "/v1/routines")).status).toBe(401);
	});

	it("exports each user's turns with their name, and one user's alone", async () => {
		await start();
		await ask(MARCO, "one");
		await ask(ANN, "two");
		const lines = async (query: string) =>
			(await (await get(SERVER, `/v1/rollouts${query}`)).text())
				.trim()
				.split("\n")
				.map((line) => (JSON.parse(line) as { gbot: { user?: string } }).gbot.user);
		expect(await lines("")).toEqual(["marco", "ann"]);
		expect(await lines("?user=ann")).toEqual(["ann"]);
		expect(await lines("?exclude_user=ann")).toEqual(["marco"]);
	});

	it("takes each user's email into their conversation and answers them there", async () => {
		const sent: { to: string; subject: string; text: string }[] = [];
		const sendgrid = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk: Buffer) => {
				body += chunk.toString();
			});
			request.on("end", () => {
				const mail = JSON.parse(body) as {
					personalizations: { to: { email: string }[] }[];
					subject: string;
					content: { value: string }[];
				};
				sent.push({
					to: mail.personalizations[0]?.to[0]?.email ?? "",
					subject: mail.subject,
					text: mail.content[0]?.value ?? "",
				});
				response.writeHead(202).end();
			});
		});
		await new Promise<void>((done) => sendgrid.listen(0, "127.0.0.1", done));
		try {
			gbot = await startGbot(
				resolveConfig(
					{
						agent,
						storage: dir,
						http: { listen: "127.0.0.1:0", token: SERVER },
						router: { batchMs: 0 },
						memory: false,
						helpers: false,
						review: false,
						compaction: false,
						feedback: false,
						users,
						email: {
							from: "bot@agent.example.com",
							apiKey: "SG.test",
							inboundSecret: "inbound-secret-0123456789",
						},
					},
					dir,
				),
				{
					models: scriptedModels(),
					sendgrid: { apiBase: `http://127.0.0.1:${(sendgrid.address() as AddressInfo).port}` },
				},
			);
			const mail = (from: string, id: string, text: string) => ({
				from,
				subject: "Hi",
				text,
				headers: `Message-ID: <${id}@example.com>\n`,
				SPF: "pass",
				dkim: "{@example.com : pass}",
			});
			expect(gbot.email?.receive(mail("eve@example.com", "e1", "hello"))).toEqual({
				dropped: "eve@example.com is not a user of this agent",
			});
			const taken = gbot.email?.receive(mail("Ann <ann@example.com>", "a1", "call send_to_user"));
			expect(taken).toHaveProperty("id");
			await gbot.router.wait((taken as { id: string }).id);
			const deadline = Date.now() + 5_000;
			while (sent.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
			// The note and the answer both go to Ann, not to the owner.
			expect(sent.map((mail) => [mail.to, mail.subject, mail.text]).sort()).toEqual([
				["ann@example.com", "From family", "a note for you"],
				["ann@example.com", "Re: Hi", "tool said: Sent."],
			]);
			expect((await ask(ANN, "how many?")).body.text).toBe("2 messages; tools: send_to_user,vault,where");
		} finally {
			await gbot?.close();
			gbot = undefined;
			sendgrid.close();
		}
	});

	it("holds a helper to the rules of the user who started it", async () => {
		await start({
			helpers: {},
			users: { ...users, ann: { ...users?.ann, tools: { deny: ["vault"] } } },
		});
		const answer = await ask(ANN, "call helper");
		expect(answer.body.text).toMatch(/^tool said: /);
		// The helper inherits Ann's tools, so it is not offered the vault; the hook would refuse it too.
		expect(answer.body.text).toContain("[helper scout answered]");
		expect(answer.body.text).toContain("vault is not available");
		expect(ran).toEqual([]);
	});

	it("stops a user's turns once their own budget is used up, and only theirs", async () => {
		await start({ users: { ...users, ann: { ...users?.ann, budget: { dailyUsd: 1.5 } } } });
		expect((await ask(ANN, "one")).body.text).toMatch(/^1 messages/);
		// The faux model costs nothing: charge Ann as two priced answers would.
		await gbot!.users?.charge("ann", 1);
		expect((await ask(ANN, "two")).body.text).toMatch(/^2 messages/);
		await gbot!.users?.charge("ann", 1);
		expect(gbot!.users?.spent("ann")).toBe(2);
		const refused = await ask(ANN, "three");
		expect(refused.body).toMatchObject({
			status: "unanswered",
			reason: "ann's daily budget of $1.50 is used up; ask again tomorrow",
		});
		expect((await ask(MARCO, "mine")).body.text).toMatch(/^1 messages/);
		await gbot!.close();
		gbot = undefined;
		await start({ users: { ...users, ann: { ...users?.ann, budget: { dailyUsd: 1.5 } } } });
		expect((await ask(ANN, "after a restart")).body).toMatchObject({ status: "unanswered" });
	});

	it("keeps what the agent learns about a member in their own profile", async () => {
		await start({ memory: {} });
		expect((await ask(ANN, "call memory_profile")).body.text).toBe("tool said: Profile of ann saved.");
		expect((await gbot!.memory?.core())?.profile).toBe("");
		const ann = gbot!.users!.conversation("ann").id;
		expect(await gbot!.memory?.userProfile(ann)).toBe("Ann plays the cello.");
		expect((await ask(MARCO, "call memory_profile")).body.text).toBe("tool said: Profile saved.");
		expect((await gbot!.memory?.core())?.profile).toBe("Ann plays the cello.");
	});

	it("lets an approver decide a tool's requests, but never their own", async () => {
		await start({ approvals: { tools: ["vault"], approvers: { vault: ["ann"] } } });
		const post = (token: string, text: string) =>
			fetch(`${gbot!.api.url}/v1/messages`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({ text }),
			});
		const pending = async (token: string) => {
			const deadline = Date.now() + 5_000;
			for (;;) {
				const list = (await (await get(token, "/v1/approvals")).json()) as {
					approvals: { code: string; status: string; user?: string; approvers?: string[] }[];
				};
				const found = list.approvals.filter((request) => request.status === "pending");
				if (found.length > 0 || Date.now() > deadline) return found;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		};
		const decide = (token: string, code: string) =>
			fetch(`${gbot!.api.url}/v1/approvals/${code}`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({ decision: "approve" }),
			});

		await post(ANN, "call vault");
		const [own] = await pending(SERVER);
		expect(own).toMatchObject({ user: "ann" });
		expect(own?.approvers).toBeUndefined();
		expect(await pending(ANN)).toEqual([]);
		expect((await decide(ANN, own!.code)).status).toBe(404);
		expect((await decide(MARCO, own!.code)).status).toBe(200);

		await post(MARCO, "call vault");
		const [marcos] = await pending(ANN);
		expect(marcos).toMatchObject({ user: "marco", approvers: ["ann"] });
		expect((await decide(ANN, marcos!.code)).status).toBe(200);
		const deadline = Date.now() + 5_000;
		while (ran.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(ran).toHaveLength(2);
	});

	it("checks approvers name users", () => {
		expect(() => resolveConfig({ agent, users, approvals: { approvers: { vault: ["zed"] } } })).toThrow(
			"approvals.approvers.vault: zed is not a user",
		);
		expect(() => resolveConfig({ agent, approvals: { approvers: { vault: ["ann"] } } })).toThrow(
			"`approvals.approvers` needs `users`",
		);
	});

	it("takes a user's group message that mentions the bot as background work, with groups on", async () => {
		const calls: { method: string; body: Record<string, unknown> }[] = [];
		const fake: typeof fetch = async (url, init) => {
			calls.push({ method: String(url).split("/").at(-1) ?? "", body: JSON.parse(String(init?.body)) });
			return new Response('{"ok":true,"result":true}', { headers: { "content-type": "application/json" } });
		};
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: "127.0.0.1:0", token: SERVER },
					router: { batchMs: 0 },
					memory: false,
					helpers: false,
					review: false,
					compaction: false,
					feedback: false,
					users,
					telegram: {
						botToken: "123:abc",
						webhookSecret: "telegram-secret-0123456789",
						groups: true,
						botUsername: "familybot",
					},
				},
				dir,
			),
			{ models: scriptedModels(), telegram: { fetch: fake } },
		);
		const group = { id: -100, type: "supergroup", title: "Family" };
		const say = (id: number, text: string, from = 4242) =>
			gbot!.telegram!.receive({ update_id: id, message: { message_id: id, from: { id: from }, chat: group, text } });
		expect(say(1, "dinner at eight?")).toEqual({ dropped: "a group message that does not mention the bot" });
		expect(say(2, "@familybot hi", 999)).toEqual({ dropped: "user 999 is not a user of this agent" });
		const taken = say(3, "@familybot what's on Saturday?") as { id: string };
		await gbot.router.wait(taken.id);
		const transcript = (await (await get(ANN, "/v1/transcript")).json()) as { items: { text: string }[] };
		expect(transcript.items[0]?.text).toBe(`ann wrote in the Telegram group "Family":\n\nwhat's on Saturday?`);
		// Background work: no reply in the group.
		expect(calls.filter((call) => call.method === "sendMessage")).toEqual([]);
	});
});
