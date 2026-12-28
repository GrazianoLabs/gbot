// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Chats: conversations beside the agent's main one, through the HTTP API, the WebSocket and `AttachClient`, kept
// across a restart, in rollouts, and refused to a user who is not the first owner.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Terminal } from "@earendil-works/pi-tui";
import { defineAgent } from "@gbot/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AttachClient,
	type AttachEvent,
	ChatsDoc,
	type Gbot,
	type GbotConfig,
	resolveConfig,
	runAttach,
	startGbot,
} from "../src/index.ts";

const TOKEN = "chats-token-0123456789";
const MEMBER = "chats-member-0123456789";

const agent = defineAgent({ name: "chatty", model: { provider: "faux", modelId: "faux-1" } });

/** Answers with what it heard, and how many of the owner's messages its context holds: one context per chat. */
function echo() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const reply = (context: { messages: { role: string; content: unknown }[] }) => {
		const inputs = context.messages.filter((message) => message.role === "user");
		const last = inputs.at(-1)?.content;
		const text = typeof last === "string" ? last : JSON.stringify(last);
		return fauxAssistantMessage(`heard ${JSON.stringify(text)}; ${inputs.length} in this context`);
	};
	faux.setResponses(Array.from({ length: 40 }, () => reply));
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

/** A terminal that renders nowhere and lets the test type. */
function fakeTerminal(): Terminal & { type(data: string): void } {
	let input: (data: string) => void = () => {};
	return {
		start: (onInput) => {
			input = onInput;
		},
		stop: () => {},
		drainInput: async () => {},
		write: () => {},
		columns: 100,
		rows: 40,
		kittyProtocolActive: false,
		moveBy: () => {},
		hideCursor: () => {},
		showCursor: () => {},
		clearLine: () => {},
		clearFromCursor: () => {},
		clearScreen: () => {},
		setTitle: () => {},
		setProgress: () => {},
		setProgramStatus: () => {},
		type: (data) => input(data),
	};
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((done) => setTimeout(done, 20));
	}
}

describe("chats", () => {
	let dir: string | undefined;
	let gbot: Gbot | undefined;

	afterEach(async () => {
		vi.restoreAllMocks();
		await gbot?.close();
		gbot = undefined;
		if (dir) await rm(dir, { recursive: true, force: true });
		dir = undefined;
	});

	async function start(extra: Partial<GbotConfig> = {}): Promise<Gbot> {
		dir ??= await mkdtemp(join(tmpdir(), "gbot-chats-"));
		gbot = await startGbot(
			resolveConfig({
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				router: { batchMs: 0 },
				memory: false,
				helpers: false,
				feedback: false,
				...extra,
			}),
			{ models: echo() },
		);
		return gbot;
	}

	async function call(method: string, path: string, body?: object, token = TOKEN) {
		const response = await fetch(`${gbot?.api.url}${path}`, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await response.text();
		const json = (response.headers.get("content-type") ?? "").startsWith("application/json");
		return { status: response.status, body: json ? JSON.parse(text) : text };
	}

	it("keeps a chat's messages and context apart from the main chat's, and names it after its first message", async () => {
		await start();
		expect((await call("GET", "/v1/chats")).body).toEqual({ chats: [{ id: "main", title: "Main", main: true }] });

		const main = await call("POST", "/v1/messages", { text: "remember the blue door", wait: true });
		expect(main.body).toMatchObject({ status: "done", text: 'heard "remember the blue door"; 1 in this context' });

		const made = await call("POST", "/v1/chats", {});
		expect(made.status).toBe(201);
		expect(made.body).toMatchObject({ title: "New chat", main: false });
		const id = made.body.id as string;

		const first = await call("POST", "/v1/messages", { text: "plan the trip to Rome", chat: id, wait: true });
		expect(first.body).toMatchObject({ status: "done", text: 'heard "plan the trip to Rome"; 1 in this context' });
		const second = await call("POST", "/v1/messages", { text: "and Florence", chat: id, wait: true });
		expect(second.body.text).toBe('heard "and Florence"; 2 in this context');

		const chats = (await call("GET", "/v1/chats")).body.chats;
		expect(chats.map((chat: { id: string; title: string }) => [chat.id, chat.title])).toEqual([
			["main", "Main"],
			[id, "plan the trip to Rome"],
		]);
		expect(chats[1].lastMessageAt).toEqual(expect.any(String));

		const mainLines = (await call("GET", "/v1/transcript")).body.items.map((item: { text: string }) => item.text);
		const chatLines = (await call("GET", `/v1/transcript?chat=${id}`)).body.items.map(
			(item: { text: string }) => item.text,
		);
		expect(mainLines).toEqual(["remember the blue door", 'heard "remember the blue door"; 1 in this context']);
		expect(chatLines).toHaveLength(4);
		expect(chatLines[0]).toBe("plan the trip to Rome");

		// A message's status, without naming its chat.
		const sent = await call("POST", "/v1/messages", { text: "and Siena", chat: id, id: "s1", wait: true });
		expect(sent.body.status).toBe("done");
		expect((await call("GET", "/v1/messages/http:s1")).body).toMatchObject({ status: "done" });

		expect((await call("PATCH", `/v1/chats/${id}`, { title: "Tuscany" })).body).toMatchObject({
			id,
			title: "Tuscany",
		});
		expect((await call("PATCH", "/v1/chats/main", { title: "x" })).status).toBe(400);
		expect((await call("PATCH", `/v1/chats/${id}`, { title: "  " })).status).toBe(400);
		expect((await call("GET", "/v1/chats/nope")).status).toBe(404);
		expect((await call("POST", "/v1/messages", { text: "hi", chat: "nope" })).status).toBe(404);
		expect((await call("GET", "/v1/transcript?chat=nope")).status).toBe(404);
	});

	it("names each rollout's chat, exports one chat, and keeps chats across a restart", async () => {
		await start();
		const id = (await call("POST", "/v1/chats", { title: "Side" })).body.id as string;
		await call("POST", "/v1/messages", { text: "in main", wait: true });
		await call("POST", "/v1/messages", { text: "in side", chat: id, wait: true });

		const lines = (text: string) =>
			text
				.split("\n")
				.filter((line) => line !== "")
				.map((line) => JSON.parse(line) as { gbot: { chat?: string } });
		const all = lines((await call("GET", "/v1/rollouts")).body);
		expect(all.map((rollout) => rollout.gbot.chat)).toEqual([undefined, id]);
		expect(lines((await call("GET", `/v1/rollouts?chat=${id}`)).body).map((r) => r.gbot.chat)).toEqual([id]);
		expect(lines((await call("GET", "/v1/rollouts?chat=main")).body).map((r) => r.gbot.chat)).toEqual([undefined]);

		await gbot?.close();
		await start();
		const chats = (await call("GET", "/v1/chats")).body.chats;
		expect(chats.map((chat: { title: string }) => chat.title)).toEqual(["Main", "Side"]);
		const again = await call("POST", "/v1/messages", { text: "still here?", chat: id, wait: true });
		expect(again.body.text).toBe('heard "still here?"; 2 in this context');
	});

	it("follows a chat over the WebSocket: its answers reach that chat's clients only", async () => {
		await start();
		const id = (await call("POST", "/v1/chats", {})).body.id as string;
		const mainClient = new AttachClient({ url: gbot?.api.url as string, token: TOKEN });
		const chatClient = new AttachClient({ url: gbot?.api.url as string, token: TOKEN, chat: id });
		const mainEvents: AttachEvent[] = [];
		const chatEvents: AttachEvent[] = [];
		mainClient.on((event) => mainEvents.push(event));
		chatClient.on((event) => chatEvents.push(event));
		try {
			await mainClient.connect();
			await chatClient.connect();
			chatClient.send("hello from the side");
			const deadline = Date.now() + 5_000;
			while (!chatEvents.some((event) => event.type === "answer")) {
				if (Date.now() > deadline) throw new Error("no answer");
				await new Promise((done) => setTimeout(done, 20));
			}
			expect(chatEvents.find((event) => event.type === "answer")).toMatchObject({
				text: 'heard "hello from the side"; 1 in this context',
			});
			expect(mainEvents.some((event) => event.type === "answer")).toBe(false);
			expect((await chatClient.transcript()).map((line) => line.text)[0]).toBe("hello from the side");
			expect((await chatClient.chats()).find((chat) => chat.id === id)?.title).toBe("hello from the side");

			// Switching chats closes the old connection without a `closed` event.
			await chatClient.switchChat("main");
			expect(chatClient.chat).toBe("main");
			expect(chatEvents.some((event) => event.type === "closed")).toBe(false);
			expect((await chatClient.transcript()).length).toBe(0);
			const made = await chatClient.createChat("Third");
			expect(made).toMatchObject({ title: "Third", main: false });
			expect((await chatClient.renameChat(made.id, "Fourth")).title).toBe("Fourth");
		} finally {
			mainClient.close();
			chatClient.close();
		}
	});

	it("deletes a chat: off the list, its clients told, its conversation gone from the storage", async () => {
		const server = await start();
		const id = (await call("POST", "/v1/chats", { title: "Doomed" })).body.id as string;
		const kept = (await call("POST", "/v1/chats", { title: "Kept" })).body.id as string;
		await call("POST", "/v1/messages", { text: "in main", wait: true });
		await call("POST", "/v1/messages", { text: "secret plans", chat: id, wait: true });
		await call("POST", "/v1/messages", { text: "in kept", chat: kept, wait: true });
		const follower = new AttachClient({ url: server.api.url, token: TOKEN, chat: id });
		const events: AttachEvent[] = [];
		follower.on((event) => events.push(event));
		try {
			await follower.connect();
			expect((await call("DELETE", "/v1/chats/main")).status).toBe(400);
			expect((await call("DELETE", "/v1/chats/nope")).status).toBe(404);
			const deleted = await call("DELETE", `/v1/chats/${id}`);
			expect(deleted.status).toBe(200);
			expect(deleted.body.deleted).toMatchObject({ id, erased: true, conversations: 1 });
			expect(deleted.body.deleted.entries).toBeGreaterThan(0);
			await until(() => events.some((event) => event.type === "chat_deleted"), "the chat_deleted event");
			await new Promise((resolve) => setTimeout(resolve, 50));
			// Its socket closed, which is no news: the client heard why.
			expect(events.some((event) => event.type === "closed")).toBe(false);
		} finally {
			follower.close();
		}
		expect((await call("GET", "/v1/chats")).body.chats.map((chat: { id: string }) => chat.id)).toEqual([
			"main",
			kept,
		]);
		expect((await call("GET", `/v1/chats/${id}`)).status).toBe(404);
		expect((await call("GET", `/v1/transcript?chat=${id}`)).status).toBe(404);
		expect((await call("POST", "/v1/messages", { text: "hi", chat: id })).status).toBe(404);
		expect((await call("DELETE", `/v1/chats/${id}`)).status).toBe(404);
		const rollouts = (await call("GET", "/v1/rollouts")).body as string;
		expect(rollouts).not.toContain("secret plans");
		// The others carry on.
		const again = await call("POST", "/v1/messages", { text: "still here", chat: kept, wait: true });
		expect(again.body.text).toBe('heard "still here"; 2 in this context');
		const main = await call("POST", "/v1/messages", { text: "main too", wait: true });
		expect(main.body.text).toBe('heard "main too"; 2 in this context');

		await gbot?.close();
		const again2 = await start();
		expect((await call("GET", "/v1/chats")).body.chats.map((chat: { id: string }) => chat.id)).toEqual([
			"main",
			kept,
		]);
		// pi-durable caches recent records in memory: the conversation is gone from the process at restart.
		expect(
			await again2.agents[0]?.host.harness.conversation(Number(id) as never, BACKGROUND_CONTEXT),
		).toBeUndefined();
	});

	it("finishes a delete a crash cut off when the chats open again", async () => {
		const server = await start();
		const host = server.agents[0]?.host;
		const id = (await call("POST", "/v1/chats", {})).body.id as string;
		await call("POST", "/v1/messages", { text: "half gone", chat: id, wait: true });
		// What a delete commits before it removes the rows: off the list, and recorded as being erased.
		await host?.root.commit(async (tx) => {
			const doc = await tx.doc(ChatsDoc);
			delete doc.chats[id];
			doc.erasing = [Number(id)];
		}, BACKGROUND_CONTEXT);
		await gbot?.close();
		const again = await start();
		const reopened = again.agents[0]?.host;
		expect(await reopened?.harness.conversation(Number(id) as never, BACKGROUND_CONTEXT)).toBeUndefined();
		expect((await reopened?.harness.snapshot(ChatsDoc, BACKGROUND_CONTEXT))?.erasing).toBeUndefined();
		expect((await call("GET", "/v1/chats")).body.chats).toHaveLength(1);
	});

	it("are the first owner's: another user is refused", async () => {
		await start({
			users: {
				marco: { role: "owner" },
				ann: { role: "member", token: MEMBER },
			},
		});
		const id = (await call("POST", "/v1/chats", {})).body.id as string;
		expect((await call("GET", "/v1/chats", undefined, MEMBER)).status).toBe(403);
		expect((await call("POST", "/v1/messages", { text: "hi", chat: id }, MEMBER)).status).toBe(403);
		expect((await call("GET", `/v1/transcript?chat=${id}`, undefined, MEMBER)).status).toBe(403);
		// Their own conversation is unchanged.
		const own = await call("POST", "/v1/messages", { text: "mine", wait: true }, MEMBER);
		expect(own.body).toMatchObject({ status: "done", text: 'heard "mine"; 1 in this context' });
		// The server's token speaks for the first owner in a chat, and their rollouts name both.
		await call("POST", "/v1/messages", { text: "owner side", chat: id, wait: true });
		const rollouts = (await call("GET", `/v1/rollouts?chat=${id}`)).body as string;
		expect(JSON.parse(rollouts.trim()).gbot).toMatchObject({ chat: id, user: "marco" });
	});

	it("/new starts a chat in gbot attach, /chats switches back to the main one, /rename names it, /delete deletes it", async () => {
		const server = await start();
		vi.spyOn(console, "log").mockImplementation(() => {});
		const terminal = fakeTerminal();
		const started = vi.spyOn(terminal, "start");
		const done = runAttach({ url: server.api.url, token: TOKEN, terminal });
		await until(() => started.mock.calls.length > 0, "the terminal");
		const enter = (text: string) => {
			for (const char of text) terminal.type(char);
			terminal.type("\r");
		};
		const lines = async (chat?: string) =>
			(await call("GET", `/v1/transcript${chat === undefined ? "" : `?chat=${chat}`}`)).body.items.map(
				(item: { text: string }) => item.text,
			);

		enter("/new Trip");
		await until(() => server.agents[0]?.chats.list().length === 2, "the new chat");
		const id = server.agents[0]?.chats.list()[1]?.id as string;
		enter("hello trip");
		await until(async () => (await lines(id)).length === 2, "the chat's answer");
		expect(await lines()).toEqual([]);

		enter("/rename Rome");
		await until(() => server.agents[0]?.chats.get(id)?.title === "Rome", "the new title");

		enter("/chats");
		await new Promise((resolve) => setTimeout(resolve, 100));
		enter("/chats 1");
		await new Promise((resolve) => setTimeout(resolve, 200));
		enter("hello main");
		await until(async () => (await lines()).length === 2, "the main chat's answer");
		expect((await lines())[0]).toBe("hello main");
		expect(await lines(id)).toHaveLength(2);

		// /delete asks first, then deletes the chat followed, and goes back to the main chat.
		enter("/chats 2");
		await new Promise((resolve) => setTimeout(resolve, 200));
		enter("/delete");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(server.agents[0]?.chats.get(id)).toBeDefined();
		enter("/delete");
		await until(() => server.agents[0]?.chats.get(id) === undefined, "the delete");
		enter("back in main");
		await until(async () => (await lines()).length === 4, "the main chat's second answer");
		terminal.type("\x04");
		expect(await done).toBe(0);
	});
});
