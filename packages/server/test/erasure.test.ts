// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	defineConfig,
	type Erasure,
	ErasureRefused,
	type Gbot,
	type MessageStatus,
	type RetentionSettings,
	resolveConfig,
	startGbot,
	UnknownUser,
	type UserConversations,
} from "../src/index.ts";
import { MessageLogDoc } from "../src/router.ts";

const TOKEN = "test-token-0123456789";
const ANN = "ann-token-0123456789ab";
const ANN_SECRET = "ann-secret-9d1f-account-4417";
const BOB_SECRET = "bob-secret-77aa-account-9032";

/** Says where the conversation works, which makes its working directory. */
const where = defineTool({
	name: "where",
	description: "Say where you work.",
	parameters: Type.Object({}),
	execute: async (_args, api) => ({ output: [{ type: "text", text: api.env?.cwd ?? "nowhere" }] }),
});

const agent = defineAgent({ name: "desk", model: { provider: "faux", modelId: "faux-1" }, tools: [where] });

/** A model that repeats the last message and says how many it has seen; `where` makes it call the tool first. */
function scriptedModels(now: () => number = Date.now): Models {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const text = (content: unknown) =>
		typeof content === "string"
			? content
			: (content as { text?: string }[]).map((block) => block.text ?? "").join("");
	const respond = (context: { messages: unknown[] }) => {
		const messages = (context.messages as { role: string; content: unknown }[]).filter((m) => m.role !== "system");
		const last = messages.at(-1) as { role: string; content: unknown };
		if (last.role === "toolResult") return fauxAssistantMessage(`working in ${text(last.content)}`);
		if (text(last.content).trim() === "where") {
			return fauxAssistantMessage(fauxToolCall("where", {}), { stopReason: "toolUse" });
		}
		const seen = messages.filter((message) => message.role === "user").length;
		return fauxAssistantMessage(`message ${seen}: ${text(last.content)}`);
	};
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0)
						faux.appendResponses([(context) => ({ ...respond(context), timestamp: now() })]);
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

describe("erasure", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-erasure-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(
		options: { retention?: RetentionSettings; memory?: boolean; now?: () => number } = {},
	): Promise<Gbot> {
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
					users: {
						marco: { role: "owner" },
						ann: { role: "member", token: ANN },
						bob: { role: "member" },
					},
					...(options.retention === undefined ? {} : { retention: options.retention }),
				},
				dir,
			),
			{
				models: scriptedModels(options.now),
				now: options.now,
				...(options.memory ? { storage: new MemoryStorage() } : {}),
			},
		);
		return gbot;
	}

	async function ask(user: string, text: string): Promise<MessageStatus> {
		const id = (gbot as Gbot).router.accept({ channel: "test", user, text });
		return (await (gbot as Gbot).router.wait(id)) as MessageStatus;
	}

	function api(path: string, init: RequestInit = {}, token = TOKEN) {
		return fetch(`${(gbot as Gbot).api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${token}`, ...init.headers },
		});
	}

	/** Everything the storage has on disk: the database file and its write-ahead log. */
	async function onDisk(): Promise<string> {
		const file = join(dir, "desk.sqlite");
		const parts = [await readFile(file)];
		if (existsSync(`${file}-wal`)) parts.push(await readFile(`${file}-wal`));
		return Buffer.concat(parts).toString("latin1");
	}

	it("removes a user's conversation from storage, and leaves everyone else's", async () => {
		await start();
		const users = (gbot as Gbot).users as UserConversations;
		const erasure = (gbot as Gbot).erasure as Erasure;
		expect(await ask("ann", `my card is ${ANN_SECRET}`)).toMatchObject({
			text: `message 1: my card is ${ANN_SECRET}`,
		});
		const told = (await ask("ann", "where")) as { text?: string };
		const at = told.text?.replace("working in ", "") as string;
		expect(existsSync(at)).toBe(true);
		expect(await ask("bob", `mine is ${BOB_SECRET}`)).toMatchObject({ status: "done" });
		expect(await ask("marco", "hello")).toMatchObject({ status: "done" });
		const old = users.conversation("ann").id;
		expect(await onDisk()).toContain(ANN_SECRET);

		const report = await erasure.erase("ann");
		expect(report).toMatchObject({ user: "ann", reason: "request", erased: { conversations: 1, submissions: 2 } });
		expect(report.erased.entries).toBeGreaterThan(3);
		expect(report.erased.tasks).toBeGreaterThan(1);
		expect(report.erased.records).toBe(2);
		expect(report.erased.files).toBe(1);
		expect(report.kept.length).toBeGreaterThan(0);
		expect(JSON.stringify(report)).not.toContain(ANN_SECRET);

		// Nothing of it is left in the files, and Bob's is all there.
		const disk = await onDisk();
		expect(disk).not.toContain(ANN_SECRET);
		expect(disk).toContain(BOB_SECRET);
		expect(existsSync(at)).toBe(false);
		const log = await (gbot as Gbot).host.harness.snapshot(MessageLogDoc, BACKGROUND_CONTEXT);
		expect(Object.keys(log?.conversations ?? {})).not.toContain(String(old));
		expect(await users.erasing()).toEqual({});

		// Ann is still a user, with a new conversation that knows nothing of the old one.
		expect(users.conversation("ann").id).not.toBe(old);
		expect(await ask("ann", "hello again")).toMatchObject({ status: "done", text: "message 1: hello again" });
		expect(await ask("bob", "still here?")).toMatchObject({ status: "done", text: "message 2: still here?" });

		// And it stays so after a restart.
		await (gbot as Gbot).close();
		await start();
		// pi-durable 1.7 caches recent records in memory, so the old conversation is gone from the process at restart.
		expect(await (gbot as Gbot).host.harness.conversation(old, BACKGROUND_CONTEXT)).toBeUndefined();
		expect(await ask("ann", "and now?")).toMatchObject({ text: "message 2: and now?" });
		expect(await onDisk()).not.toContain(ANN_SECRET);
	});

	it("still exports rollouts: everyone else's turns, and the erased user's new ones", async () => {
		await start();
		const erasure = (gbot as Gbot).erasure as Erasure;
		const turns = async () => {
			const response = await api("/v1/rollouts");
			expect(response.status).toBe(200);
			const lines = (await response.text()).trim().split("\n").filter(Boolean);
			return lines.map((line) => JSON.parse(line) as { gbot: { user?: string }; response: { output: unknown } });
		};
		const users = async () => (await turns()).map((turn) => turn.gbot.user);
		await ask("ann", `my card is ${ANN_SECRET}`);
		await ask("bob", `mine is ${BOB_SECRET}`);
		await ask("marco", "hello");
		// What must be kept is exported before the erasure: one user's turns on their own.
		const kept = await (await api("/v1/rollouts?user=ann")).text();
		expect(kept).toContain(ANN_SECRET);
		expect((await users()).sort()).toEqual(["ann", "bob", "marco"]);

		await erasure.erase("ann");
		const after = await turns();
		expect(after.map((turn) => turn.gbot.user).sort()).toEqual(["bob", "marco"]);
		expect(JSON.stringify(after)).not.toContain(ANN_SECRET);
		expect(JSON.stringify(after)).toContain(BOB_SECRET);

		await ask("ann", "hello again");
		expect((await users()).sort()).toEqual(["ann", "bob", "marco"]);
		expect(await (await api("/v1/rollouts?user=ann")).text()).toContain("message 1: hello again");
	});

	it("erases over the API, for the server's token and an owner's only", async () => {
		await start();
		await ask("ann", `my card is ${ANN_SECRET}`);
		expect((await api("/v1/users/ann/conversation", { method: "DELETE" }, ANN)).status).toBe(403);
		expect((await api("/v1/users/zoe/conversation", { method: "DELETE" })).status).toBe(404);
		const first = await api("/v1/users/marco/conversation", { method: "DELETE" });
		expect(first.status).toBe(409);
		expect(((await first.json()) as { error: string }).error).toContain("first owner");
		expect((await api("/v1/users/ann/conversation")).status).toBe(405);
		const response = await api("/v1/users/ann/conversation", { method: "DELETE" });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ user: "ann", reason: "request", erased: { conversations: 1 } });
		expect(await onDisk()).not.toContain(ANN_SECRET);
		const transcript = (await (await api("/v1/transcript", {}, ANN)).json()) as { items: unknown[] };
		expect(transcript.items).toEqual([]);
	});

	it("refuses the first owner, an unknown user, and a storage it did not open", async () => {
		await start();
		const erasure = (gbot as Gbot).erasure as Erasure;
		await expect(erasure.erase("marco")).rejects.toBeInstanceOf(ErasureRefused);
		await expect(erasure.erase("zoe")).rejects.toBeInstanceOf(UnknownUser);
		await (gbot as Gbot).close();
		await start({ memory: true });
		expect(((gbot as Gbot).erasure as Erasure).available).toBe(false);
		await expect(((gbot as Gbot).erasure as Erasure).erase("ann")).rejects.toThrow("cannot be erased from");
		// The refusal left her conversation as it was.
		expect(await ask("ann", "hello")).toMatchObject({ status: "done" });
	});

	it("refuses a user's messages while their conversation is being erased", async () => {
		await start();
		const users = (gbot as Gbot).users as UserConversations;
		users.block("ann", true);
		expect(await ask("ann", "hello")).toMatchObject({ status: "unanswered" });
		expect(users.refusal("ann")).toContain("being erased");
		users.block("ann", false);
		expect(await ask("ann", "hello")).toMatchObject({ status: "done" });
	});

	it("erases conversations that have been idle for the retention period", async () => {
		let now = Date.UTC(2030, 0, 1);
		await start({ now: () => now, retention: { idleDays: 20 / 86_400_000, everyMinutes: 60 } });
		const erasure = (gbot as Gbot).erasure as Erasure;
		await ask("ann", `my card is ${ANN_SECRET}`);
		await ask("marco", "an owner's note");
		expect(await erasure.sweep()).toEqual([]);
		now += 60;
		await ask("bob", `mine is ${BOB_SECRET}`);
		const reports = await erasure.sweep();
		expect(reports.map((report) => [report.user, report.reason])).toEqual([["ann", "retention"]]);
		const disk = await onDisk();
		expect(disk).not.toContain(ANN_SECRET);
		expect(disk).toContain(BOB_SECRET);
		expect(disk).toContain("an owner's note");
		// A conversation that is empty has nothing to erase.
		now += 60;
		expect((await erasure.sweep()).map((report) => report.user)).toEqual(["bob"]);
		expect(await erasure.sweep()).toEqual([]);
	});

	it("finishes at the next start an erasure that was cut off", async () => {
		await start();
		const users = (gbot as Gbot).users as UserConversations;
		await ask("ann", `my card is ${ANN_SECRET}`);
		// As far as an erasure gets before it removes anything: the user has a new conversation, the old one is marked.
		const { old } = await users.replace("ann");
		expect(await users.erasing()).toEqual({ ann: [Number(old.id)] });
		await (gbot as Gbot).close();
		expect(await onDisk()).toContain(ANN_SECRET);
		const lines: string[] = [];
		gbot = undefined;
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
					users: { marco: { role: "owner" }, ann: { role: "member", token: ANN }, bob: { role: "member" } },
				},
				dir,
			),
			{ models: scriptedModels(), onLog: (line) => lines.push(line) },
		);
		expect(lines.join("\n")).toContain("erased ann's conversation (recovery)");
		expect(await onDisk()).not.toContain(ANN_SECRET);
		expect(await ((gbot as Gbot).users as UserConversations).erasing()).toEqual({});
		expect(await ask("ann", "hello")).toMatchObject({ status: "done", text: "message 1: hello" });
	});

	it("wants `users` for retention, and a positive number of days", () => {
		expect(() => defineConfig({ agent, retention: { idleDays: 30 } })).toThrow("`retention` needs `users`");
		expect(() => defineConfig({ agent, users: { marco: { role: "owner" } }, retention: { idleDays: 0 } })).toThrow(
			"`retention.idleDays` must be a positive number of days",
		);
	});
});
