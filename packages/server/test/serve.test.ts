// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
	AgentHost,
	defineConfig,
	definitionRevision,
	echoModels,
	type Gbot,
	loadConfig,
	MessageConflict,
	MessageLogDoc,
	type RouterEvent,
	resolveConfig,
	startGbot,
	VERSION,
} from "../src/index.ts";
import { openSqlite } from "../src/serve.ts";

const agent = defineAgent({ name: "api", model: { provider: "faux", modelId: "faux-1" } });
/** The definition every answer names: the agent has not been changed. */
const definition = { revision: definitionRevision(agent.model, undefined) };
const TOKEN = "test-token-0123456789";

describe("gbot server", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-serve-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	/** `onDisk`: SQLite in `dir`, as `gbot serve` keeps it, so a second start opens what the first left. */
	async function start(
		options: {
			models?: Models;
			batchMs?: number;
			onDisk?: boolean;
			product?: { name: string; version?: string };
		} = {},
	) {
		const echo = echoModels();
		const config = resolveConfig(
			{
				agent,
				model: echo.model,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				...(options.product === undefined ? {} : { product: options.product }),
				router: { batchMs: options.batchMs ?? 0 },
			},
			dir,
		);
		gbot = await startGbot(config, {
			models: options.models ?? echo.models,
			...(options.onDisk === true ? {} : { storage: new MemoryStorage() }),
		});
		return gbot;
	}

	function api(path: string, init: RequestInit = {}, token = TOKEN) {
		return fetch(`${gbot!.api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
		});
	}

	function events(): Promise<{
		socket: WebSocket;
		received: RouterEvent[];
		next: (type: string) => Promise<RouterEvent>;
	}> {
		const socket = new WebSocket(`${gbot!.api.url.replace("http", "ws")}/v1/events?token=${TOKEN}`);
		const received: RouterEvent[] = [];
		const waiters: { type: string; done: (event: RouterEvent) => void }[] = [];
		socket.on("message", (data) => {
			const event = JSON.parse(data.toString()) as RouterEvent;
			received.push(event);
			for (const waiter of [...waiters]) {
				if (waiter.type === event.type) {
					waiters.splice(waiters.indexOf(waiter), 1);
					waiter.done(event);
				}
			}
		});
		const next = (type: string) => new Promise<RouterEvent>((done) => waiters.push({ type, done }));
		return new Promise((done, fail) => {
			socket.once("error", fail);
			socket.once("open", () => done({ socket, received, next }));
		});
	}

	it("serves the dashboard page without a token, and its data only with one", async () => {
		await start();
		const page = await fetch(`${gbot!.api.url}/dashboard`);
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(await page.text()).toContain('<script src="/dashboard.js"></script>');
		const script = await fetch(`${gbot!.api.url}/dashboard.js`);
		expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		expect(await script.text()).toContain("/v1/agents/");
		const markdown = await fetch(`${gbot!.api.url}/markdown.js`);
		expect(markdown.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		expect(await markdown.text()).toContain("gbotMarkdown");
		expect((await fetch(`${gbot!.api.url}/v1/agents`)).status).toBe(401);
	});

	it("names the product it runs as in /v1/health, and keeps gbot's version", async () => {
		await start({ product: { name: "Ergo", version: "0.6.4" } });
		const health = (await (await fetch(`${gbot!.api.url}/v1/health`)).json()) as Record<string, unknown>;
		expect(health.product).toEqual({ name: "Ergo", version: "0.6.4" });
		expect(health.version).toBe(VERSION);
		expect(() => resolveConfig({ agent, product: { name: " " } }, dir)).toThrow(/product\.name/);
	});

	it("answers a message over HTTP, and refuses a wrong token", async () => {
		await start();
		expect((await fetch(`${gbot!.api.url}/v1/health`)).status).toBe(200);
		expect((await api("/v1/transcript", {}, "wrong-token-0123456789")).status).toBe(401);
		expect((await fetch(`${gbot!.api.url}/v1/transcript`)).status).toBe(401);

		const response = await api("/v1/messages", { method: "POST", body: JSON.stringify({ text: "hi", wait: true }) });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: expect.stringMatching(/^http:/),
			status: "done",
			text: "echo: hi",
			definition,
		});

		const { items } = (await (await api("/v1/transcript")).json()) as { items: { role: string; text: string }[] };
		expect(items.map(({ role, text }) => [role, text])).toEqual([
			["user", "hi"],
			["assistant", "echo: hi"],
		]);
	});

	it("acknowledges at once, and drops a retry with the same ID", async () => {
		const echo = echoModels();
		await start({ models: echo.models });
		const post = () => api("/v1/messages", { method: "POST", body: JSON.stringify({ text: "once", id: "m-1" }) });
		const first = await post();
		expect(first.status).toBe(202);
		expect(await first.json()).toMatchObject({ id: "http:m-1" });
		expect((await post()).status).toBe(202);
		const answered = await (await api("/v1/messages/http%3Am-1?wait=true")).json();
		expect(answered).toEqual({ id: "http:m-1", status: "done", text: "echo: once", definition });
		const { items } = (await (await api("/v1/transcript")).json()) as { items: unknown[] };
		expect(items).toHaveLength(2);
		expect((await api("/v1/messages/http%3Anope")).status).toBe(404);
	});

	it("refuses a used ID with other text with 409, and answers 202 once a message is logged", async () => {
		await start({ batchMs: 60_000 });
		const post = (text: string) => api("/v1/messages", { method: "POST", body: JSON.stringify({ text, id: "m-1" }) });
		const first = await post("first");
		expect(first.status).toBe(202);
		const log = await gbot!.host.harness.snapshot(MessageLogDoc, BACKGROUND_CONTEXT);
		expect(Object.values(log?.conversations ?? {})[0]).toMatchObject({ "http:m-1": { text: "first" } });
		const reused = await post("second");
		expect(reused.status).toBe(409);
		expect(await reused.json()).toMatchObject({ id: "http:m-1", error: expect.stringContaining("new ID") });
		expect((await post("first")).status).toBe(202);
	});

	it("after a crash, submits what the router held, and still knows batched messages and their text", async () => {
		// A first server batches two messages and stops: the batch is stored under batch:test:b1,test:b2.
		await start({ batchMs: 60_000, onDisk: true });
		gbot!.router.accept({ channel: "test", id: "b1", text: "b1" });
		gbot!.router.accept({ channel: "test", id: "b2", text: "b2" });
		await gbot!.close();
		gbot = undefined;
		// Then the log as a SIGKILL would leave it: one message still held, and a batch formed but not yet submitted.
		const echo = echoModels();
		const host = await AgentHost.open({
			agent: { ...agent, model: echo.model },
			storage: await openNodeSqliteStorage(join(dir, "api.sqlite")),
			models: echo.models,
		});
		const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
		await host.root.commit(async (tx) => {
			const log = await tx.doc(MessageLogDoc);
			const messages = log.conversations[String(host.root.id)] ?? {};
			messages["test:held"] = { hash: hash("held"), priority: "owner", text: "held" };
			for (const id of ["f1", "f2"]) {
				messages[`test:${id}`] = { hash: hash(id), priority: "owner", text: id, request: "batch:test:f1,test:f2" };
			}
			log.conversations[String(host.root.id)] = messages;
		}, BACKGROUND_CONTEXT);
		await host.close();

		await start({ batchMs: 60_000, onDisk: true });
		const router = gbot!.router;
		expect(await router.wait("test:held")).toMatchObject({ status: "done", text: "echo: held" });
		expect(await router.wait("test:f1")).toMatchObject({ status: "done", text: "echo: f1\n\nf2" });
		// A retry of one batched message gets the batch's answer; the same ID with other text is refused.
		expect(router.accept({ channel: "test", id: "b2", text: "b2" })).toBe("test:b2");
		expect(await router.wait("test:b2")).toMatchObject({ status: "done", text: "echo: b1\n\nb2" });
		expect(() => router.accept({ channel: "test", id: "b1", text: "other" })).toThrow(MessageConflict);
		const { items } = (await (await api("/v1/transcript")).json()) as { items: { role: string }[] };
		expect(items.filter((item) => item.role === "user")).toHaveLength(3);
	});

	it("batches messages that arrive together into one input, and pushes the answer over the WebSocket", async () => {
		await start({ batchMs: 200 });
		const client = await events();
		const answer = client.next("answer");
		client.socket.send(JSON.stringify({ type: "message", text: "first", id: "a" }));
		client.socket.send(JSON.stringify({ type: "message", text: "second", id: "b" }));
		client.socket.send(JSON.stringify({ type: "message", text: "third", id: "c" }));
		expect(await answer).toMatchObject({
			type: "answer",
			ids: ["ws:a", "ws:b", "ws:c"],
			status: "done",
			text: "echo: first\n\nsecond\n\nthird",
		});
		expect(client.received.filter((event) => event.type === "accepted")).toHaveLength(3);
		client.socket.close();
	});

	it("submits a full batch without waiting", async () => {
		await start({ batchMs: 60_000 });
		const ids = ["1", "2", "3", "4"].map((id) => gbot!.router.accept({ channel: "test", id, text: `m${id}` }));
		expect(await gbot!.router.wait(ids[0]!)).toEqual({
			id: "test:1",
			status: "done",
			text: "echo: m1\n\nm2\n\nm3\n\nm4",
			definition,
		});
	});

	it("keeps background answers quiet; the agent reaches the user with send_to_user", async () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("send_to_user", { text: "The nightly report is ready." }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Routine done."),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		await start({ models });
		const client = await events();
		const message = client.next("message");
		const id = gbot!.router.accept({ channel: "routine", text: "Write the nightly report.", priority: "background" });
		expect(await message).toEqual({ type: "message", text: "The nightly report is ready." });
		expect(await gbot!.router.wait(id)).toMatchObject({ status: "done", text: "Routine done." });
		await new Promise((done) => setTimeout(done, 50));
		expect(client.received.map((event) => event.type)).toEqual(["ready", "message"]);
		const { items } = (await (await api("/v1/transcript")).json()) as { items: { role: string; text: string }[] };
		expect(items).toContainEqual(
			expect.objectContaining({ role: "send_to_user", text: "The nightly report is ready." }),
		);
		client.socket.close();
	});

	it("lets an owner message steer the running turn", async () => {
		let release!: () => void;
		const released = new Promise<void>((done) => {
			release = done;
		});
		let started!: () => void;
		const toolStarted = new Promise<void>((done) => {
			started = done;
		});
		const slow = defineTool({
			name: "slow",
			description: "Takes a while.",
			parameters: Type.Object({}),
			execute: async () => {
				started();
				await released;
				return { output: [{ type: "text", text: "slow done" }] };
			},
		});
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("slow", {}), { stopReason: "toolUse" }),
			(context) => {
				const users = context.messages.filter((message) => message.role === "user").length;
				return fauxAssistantMessage(`saw ${users} user messages`);
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const echo = echoModels();
		gbot = await startGbot(
			resolveConfig({
				agent: defineAgent({ ...agent, tools: [slow] }),
				model: echo.model,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				router: { batchMs: 0 },
			}),
			{ models, storage: new MemoryStorage() },
		);
		const client = await events();
		const answers: RouterEvent[] = [];
		gbot.router.subscribe((event) => event.type === "answer" && answers.push(event));
		const first = gbot.router.accept({ channel: "test", id: "1", text: "start the slow job" });
		await toolStarted;
		const second = gbot.router.accept({ channel: "test", id: "2", text: "also mention the weather" });
		await new Promise((done) => setTimeout(done, 50));
		release();
		const [a, b] = await Promise.all([gbot.router.wait(first), gbot.router.wait(second)]);
		// One run answered both: the steer joined it before the second model request.
		expect(a).toMatchObject({ status: "done", text: "saw 2 user messages" });
		expect(b).toMatchObject({ status: "done", text: "saw 2 user messages" });
		expect(faux.state.callCount).toBe(2);
		await new Promise((done) => setTimeout(done, 50));
		expect(answers).toHaveLength(2);
		expect((answers[0] as { answerId?: string }).answerId).toBe((answers[1] as { answerId?: string }).answerId);
		client.socket.close();
	});

	it("loads gbot.config.ts and resolves its paths against the file", async () => {
		const file = join(dir, "gbot.config.ts");
		await writeFile(
			file,
			`export default { agent: { name: "from-file", model: { provider: "faux", modelId: "faux-1" } }, storage: "state" };\n`,
		);
		const config = await loadConfig(file);
		expect(config.agent?.name).toBe("from-file");
		expect(config.storage).toBe(join(dir, "state"));
		expect(config.file).toBe(file);
		expect(() => defineConfig({ agent, router: { batchMs: -1 } })).toThrow(/batchMs/);
		await expect(loadConfig(join(dir, "missing.ts"))).rejects.toThrow(/no config file/);
	});
});

describe("storage lock", () => {
	it("lets one process at a time open a SQLite storage, and takes over a lock its process left", async () => {
		const dir = await mkdtemp(join(tmpdir(), "gbot-lock-"));
		const path = join(dir, "agent.sqlite");
		try {
			const storage = await openSqlite(path);
			expect((await readFile(`${path}.lock`, "utf8")).trim()).toBe(String(process.pid));
			await expect(openSqlite(path)).rejects.toThrow(`is in use by process ${process.pid} (this one)`);
			await storage.close(BACKGROUND_CONTEXT);
			expect(existsSync(`${path}.lock`)).toBe(false);

			// A process killed with -9 leaves its lock: the next open takes it over.
			const gone = spawnSync(process.execPath, ["-e", ""]).pid;
			await writeFile(`${path}.lock`, `${gone}\n`);
			const again = await openSqlite(path);
			expect((await readFile(`${path}.lock`, "utf8")).trim()).toBe(String(process.pid));
			await again.close(BACKGROUND_CONTEXT);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
