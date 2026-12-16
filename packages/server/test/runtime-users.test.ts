// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type AuditEvent,
	type AuditVerdict,
	type ErasureReport,
	type Gbot,
	type GbotConfig,
	type MessageStatus,
	type Rollout,
	type RouterEvent,
	resolveConfig,
	startGbot,
	type UserConversations,
	type UserInfo,
} from "../src/index.ts";

const TOKEN = "test-token-0123456789";
const MARCO = "marco-token-0123456789";
const CUSTOMER = "customer-token-0123456789";
const SECRET = "card-4417-1234-5678-9113";

/** A tool only members may call. */
const lookup = defineTool({
	name: "lookup",
	description: "Look an order up.",
	parameters: Type.Object({}),
	execute: async () => ({ output: [{ type: "text", text: "order 7 shipped" }] }),
});

const agent = defineAgent({ name: "desk", model: { provider: "faux", modelId: "faux-1" }, tools: [lookup] });

/** A model that says how many messages its conversation holds; `lookup` makes it call the tool first. */
function scriptedModels(): Models {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const text = (content: unknown) =>
		typeof content === "string"
			? content
			: (content as { text?: string }[]).map((block) => block.text ?? "").join("");
	const respond = (context: { messages: unknown[] }) => {
		const messages = (context.messages as { role: string; content: unknown }[]).filter((m) => m.role !== "system");
		const last = messages.at(-1) as { role: string; content: unknown };
		if (last.role === "toolResult") return fauxAssistantMessage(`tool said: ${text(last.content)}`);
		if (text(last.content).trim() === "lookup") {
			return fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" });
		}
		const seen = messages.filter((message) => message.role === "user").length;
		return fauxAssistantMessage(`message ${seen}: ${text(last.content)}`);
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

describe("users at run time", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-runtime-users-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(users: GbotConfig["users"] = { marco: { role: "owner", token: MARCO } }): Promise<Gbot> {
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: "127.0.0.1:0", token: TOKEN },
					router: { batchMs: 0 },
					memory: false,
					helpers: false,
					review: false,
					compaction: false,
					users,
				},
				dir,
			),
			{ models: scriptedModels() },
		);
		return gbot;
	}

	function api(path: string, init: RequestInit = {}, token = TOKEN) {
		return fetch(`${(gbot as Gbot).api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
		});
	}

	const put = (name: string, body: unknown = {}, token = TOKEN) =>
		api(
			`/v1/users/${name}`,
			{ method: "PUT", body: JSON.stringify(body), headers: { "x-gbot-actor": "desk:7" } },
			token,
		);

	/** Send a message as a user, with the server's token, and wait for the answer. */
	async function ask(
		user: string,
		text: string,
	): Promise<{ status: number; body: MessageStatus & { text?: string } }> {
		const response = await api("/v1/messages?wait=true", { method: "POST", body: JSON.stringify({ text, user }) });
		return { status: response.status, body: (await response.json()) as MessageStatus & { text?: string } };
	}

	const audit = async () => ((await (await api("/v1/audit")).json()) as { events: AuditEvent[] }).events;

	async function onDisk(text: string): Promise<boolean> {
		const file = join(dir, "desk.sqlite");
		const bytes = [await readFile(file), ...(existsSync(`${file}-wal`) ? [await readFile(`${file}-wal`)] : [])];
		return Buffer.concat(bytes).includes(text);
	}

	it("makes a user with a conversation of their own, which is there again after a restart", async () => {
		await start();
		const made = await put("cust-17", { budget: { dailyUsd: 2 } });
		expect(made.status).toBe(201);
		const info = (await made.json()) as UserInfo;
		expect(info).toMatchObject({
			name: "cust-17",
			role: "guest",
			source: "api",
			token: false,
			budget: { dailyUsd: 2 },
			spentTodayUsd: 0,
		});
		expect(info.created).toMatch(/^\d{4}-/);
		expect((await put("cust-18", { role: "member", token: CUSTOMER })).status).toBe(201);

		// The server's token writes as either; each has a conversation of their own.
		expect((await ask("cust-17", "hello")).body.text).toBe("message 1: hello");
		expect((await ask("cust-17", "again")).body.text).toBe("message 2: again");
		expect((await ask("cust-18", "hi")).body.text).toBe("message 1: hi");
		expect((await ask("nobody", "hi")).status).toBe(404);
		// A user's own token writes as that user, and as nobody else.
		const own = await api(
			"/v1/messages?wait=true",
			{ method: "POST", body: JSON.stringify({ text: "mine" }) },
			CUSTOMER,
		);
		expect(((await own.json()) as { text: string }).text).toBe("message 2: mine");
		const other = await api(
			"/v1/messages",
			{ method: "POST", body: JSON.stringify({ text: "x", user: "cust-17" }) },
			CUSTOMER,
		);
		expect(other.status).toBe(403);
		// A guest may not call the agent's tools; a member may.
		expect((await ask("cust-17", "lookup")).body.text).toContain("Tool lookup is not available");
		expect((await ask("cust-18", "lookup")).body.text).toBe("tool said: order 7 shipped");

		const list = ((await (await api("/v1/users")).json()) as { users: UserInfo[] }).users;
		expect(list.map((user) => [user.name, user.source, user.role, user.token])).toEqual([
			["marco", "config", "owner", true],
			["cust-17", "api", "guest", false],
			["cust-18", "api", "member", true],
		]);
		expect(JSON.stringify(list)).not.toContain(CUSTOMER);
		expect(((await (await api("/v1/users/cust-17")).json()) as UserInfo).conversation).toBe(info.conversation);
		expect((await api("/v1/users/nobody")).status).toBe(404);

		await gbot?.close();
		await start();
		const again = ((await (await api("/v1/users")).json()) as { users: UserInfo[] }).users;
		expect(again.map((user) => user.name)).toEqual(["marco", "cust-17", "cust-18"]);
		expect(again[1]).toMatchObject({ ...info, spentTodayUsd: 0 });
		expect((await ask("cust-17", "back")).body.text).toBe("message 4: back");
		const mine = await api(
			"/v1/messages?wait=true",
			{ method: "POST", body: JSON.stringify({ text: "still me" }) },
			CUSTOMER,
		);
		expect(((await mine.json()) as { text: string }).text).toBe("message 4: still me");
		// Their turns are exported like anyone's, and the server's token reads their transcript.
		const rollouts = (await (await api("/v1/rollouts?user=cust-17")).text()).trim().split("\n");
		expect(rollouts.map((line) => (JSON.parse(line) as Rollout).gbot.user)).toEqual([
			"cust-17",
			"cust-17",
			"cust-17",
			"cust-17",
		]);
		const transcript = (await (await api("/v1/transcript?user=cust-18")).json()) as { items: unknown[] };
		expect(JSON.stringify(transcript.items)).toContain("still me");
		expect((await api("/v1/transcript?user=cust-17", {}, CUSTOMER)).status).toBe(403);
	});

	it("records who made and changed each user, and never a token", async () => {
		await start();
		await put("cust-17", { token: CUSTOMER, budget: { dailyUsd: 2 } });
		// The same settings again change nothing and are not an event.
		expect((await put("cust-17", { budget: { dailyUsd: 2 } })).status).toBe(200);
		const changed = await put("cust-17", { role: "member", token: null, tools: { deny: ["lookup"] }, budget: null });
		expect(changed.status).toBe(200);
		expect((await changed.json()) as UserInfo).toMatchObject({
			role: "member",
			token: false,
			tools: { deny: ["lookup"] },
		});
		expect(((await (await api("/v1/users/cust-17")).json()) as UserInfo).budget).toBeUndefined();
		// The token is no longer theirs, and their conversation has their new tools.
		expect((await api("/v1/messages", { method: "POST", body: '{"text":"x"}' }, CUSTOMER)).status).toBe(401);
		expect((await ask("cust-17", "lookup")).body.text).toContain("Tool lookup is not available");

		const events = await audit();
		expect(events.map((event) => [event.type, event.actor, event.onBehalfOf])).toEqual([
			["user.created", "server", "desk:7"],
			["user.changed", "server", "desk:7"],
		]);
		expect(events[0]?.data).toMatchObject({ user: "cust-17", role: "guest", token: true, budget: { dailyUsd: 2 } });
		expect(typeof events[0]?.data.conversation).toBe("number");
		expect(events[1]?.data).toMatchObject({
			user: "cust-17",
			role: "member",
			token: false,
			tools: { deny: ["lookup"] },
			changed: ["role", "token", "tools", "budget"],
		});
		const text = JSON.stringify(events);
		expect(text).not.toContain(CUSTOMER);
		expect(text).not.toContain("tokenHash");
		expect(((await (await api("/v1/audit/verify")).json()) as AuditVerdict).ok).toBe(true);
	});

	it("refuses what would not work, and anyone but the server's token", async () => {
		await start();
		await put("cust-17", { token: CUSTOMER });
		for (const [name, body, status, problem] of [
			["Cust", {}, 400, "lower case letters, digits and dashes"],
			["cust-1", { role: "owner" }, 400, "role must be member or guest"],
			["cust-1", { token: "short" }, 400, "token must be at least 16 characters"],
			["cust-1", { budget: { dailyUsd: 0 } }, 400, "budget.dailyUsd must be a positive number"],
			["cust-1", { email: ["a@example.com"] }, 400, "is reached over HTTP"],
			["cust-1", { nickname: "x" }, 400, "not `nickname`"],
			["cust-1", { token: CUSTOMER }, 409, "token is also cust-17's"],
			["cust-1", { token: MARCO }, 409, "token is also marco's"],
			["marco", { role: "guest" }, 409, "marco is a user of the config file"],
		] as const) {
			const response = await put(name, body);
			expect([name, response.status]).toEqual([name, status]);
			expect(((await response.json()) as { error: string }).error).toContain(problem);
		}
		expect((await api("/v1/users/cust-1")).status).toBe(404);
		// An owner reads the users; only the server's token changes them.
		expect((await api("/v1/users", {}, MARCO)).status).toBe(200);
		expect((await put("cust-2", {}, MARCO)).status).toBe(403);
		expect((await api("/v1/users/cust-17", { method: "DELETE" }, MARCO)).status).toBe(403);
		expect((await api("/v1/users", {}, CUSTOMER)).status).toBe(403);
		expect((await api("/v1/users/marco", { method: "DELETE" })).status).toBe(409);
		expect((await api("/v1/users/nobody", { method: "DELETE" })).status).toBe(404);
		expect((await audit()).map((event) => event.type)).toEqual(["user.created"]);
	});

	it("removes a user and erases their conversation, and says so in the audit trail", async () => {
		const g = await start();
		await put("cust-17");
		await put("cust-18");
		const heard: RouterEvent[] = [];
		const stop = g.router.subscribe((event) => heard.push(event));
		await ask("cust-17", `my number is ${SECRET}`);
		await ask("cust-18", "keep me");
		expect(heard.some((event) => event.user === "cust-17")).toBe(true);
		expect(await onDisk(SECRET)).toBe(true);

		const removed = await api("/v1/users/cust-17", { method: "DELETE", headers: { "x-gbot-actor": "desk:7" } });
		expect(removed.status).toBe(200);
		const report = (await removed.json()) as ErasureReport;
		expect(report).toMatchObject({ user: "cust-17", reason: "removed" });
		expect(report.erased.conversations).toBe(1);
		expect(report.erased.entries).toBeGreaterThan(0);
		expect(await onDisk(SECRET)).toBe(false);
		expect(await onDisk("keep me")).toBe(true);
		stop();

		// The user is gone: no messages, no transcript, no rollouts; everyone else is as before.
		expect((await ask("cust-17", "hello?")).status).toBe(404);
		expect((await api("/v1/users/cust-17")).status).toBe(404);
		expect((await ask("cust-18", "still here")).body.text).toBe("message 2: still here");
		const rollouts = (await (await api("/v1/rollouts")).text()).trim().split("\n");
		expect(rollouts.map((line) => (JSON.parse(line) as Rollout).gbot.user)).toEqual(["cust-18", "cust-18"]);

		const events = await audit();
		expect(events.map((event) => [event.type, event.actor, event.data.user])).toEqual([
			["user.created", "server", "cust-17"],
			["user.created", "server", "cust-18"],
			["user.removed", "server", "cust-17"],
			["conversation.erased", "server", "cust-17"],
		]);
		expect(events[2]?.onBehalfOf).toBe("desk:7");
		expect(events[3]?.data.reason).toBe("removed");
		expect(JSON.stringify(events)).not.toContain(SECRET);

		// Gone after a restart too, and the name can be used again, for a new conversation.
		await gbot?.close();
		await start();
		expect((await api("/v1/users/cust-17")).status).toBe(404);
		expect((await put("cust-17")).status).toBe(201);
		expect((await ask("cust-17", "new")).body.text).toBe("message 1: new");
	});

	it("erases a user's conversation and leaves the user, as for a user of the config", async () => {
		await start();
		await put("cust-17", { role: "member", budget: { dailyUsd: 2 } });
		await ask("cust-17", `my number is ${SECRET}`);
		const erased = await api("/v1/users/cust-17/conversation", { method: "DELETE" });
		expect((await erased.json()) as ErasureReport).toMatchObject({ user: "cust-17", reason: "request" });
		expect(await onDisk(SECRET)).toBe(false);
		expect((await ask("cust-17", "new")).body.text).toBe("message 1: new");

		await gbot?.close();
		await start();
		expect((await (await api("/v1/users/cust-17")).json()) as UserInfo).toMatchObject({
			source: "api",
			role: "member",
			budget: { dailyUsd: 2 },
		});
		expect((await ask("cust-17", "more")).body.text).toBe("message 2: more");
		expect((await ask("cust-17", "lookup")).body.text).toBe("tool said: order 7 shipped");
	});

	it("finishes a removal that a crash cut off", async () => {
		const g = await start();
		await put("cust-17");
		await ask("cust-17", `my number is ${SECRET}`);
		// The first half of a removal: the user is gone and the conversation is recorded as being erased.
		await (g.users as UserConversations).remove("cust-17", BACKGROUND_CONTEXT);
		expect(await onDisk(SECRET)).toBe(true);
		await gbot?.close();

		await start();
		expect(await onDisk(SECRET)).toBe(false);
		expect((await api("/v1/users/cust-17")).status).toBe(404);
		const events = await audit();
		expect(events.at(-1)).toMatchObject({
			type: "conversation.erased",
			actor: "recovery",
			data: { user: "cust-17", reason: "recovery" },
		});
	});

	it("lets the config take over a name, with the conversation the user had", async () => {
		await start();
		await put("ann");
		await ask("ann", "first");
		await gbot?.close();

		await start({ marco: { role: "owner", token: MARCO }, ann: { role: "member" } });
		expect((await (await api("/v1/users/ann")).json()) as UserInfo).toMatchObject({
			source: "config",
			role: "member",
		});
		expect((await ask("ann", "second")).body.text).toBe("message 2: second");
		expect((await put("ann", { role: "guest" })).status).toBe(409);
		expect((await audit()).at(-1)).toMatchObject({
			type: "user.changed",
			actor: "config",
			data: { user: "ann", source: "config", role: "member" },
		});
	});
});
