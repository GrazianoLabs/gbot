// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AUDIT_GENESIS,
	type AuditEvent,
	type AuditVerdict,
	canonicalJson,
	definitionRevision,
	echoModels,
	type Gbot,
	resolveConfig,
	startGbot,
	type UserConversations,
	verifyAuditChain,
} from "../src/index.ts";

const TOKEN = "test-token-0123456789";
const MARCO = "marco-token-0123456789";
const ANN = "ann-token-0123456789ab";
const SECRET = "ann-secret-9d1f-account-4417";
const OLD = "Answer as the old desk.";
const NEW = "Answer as the new desk.";

describe("the audit trail", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	const echo = echoModels();
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-audit-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(instructions = OLD): Promise<Gbot> {
		gbot = await startGbot(
			resolveConfig(
				{
					agent: defineAgent({ name: "desk", model: echo.model, instructions }),
					storage: dir,
					http: { listen: "127.0.0.1:0", token: TOKEN },
					router: { batchMs: 0 },
					memory: false,
					helpers: false,
					review: false,
					compaction: false,
					users: {
						marco: { role: "owner", token: MARCO },
						ann: { role: "member", token: ANN },
					},
				},
				dir,
			),
			{ models: echo.models },
		);
		return gbot;
	}

	function api(path: string, init: RequestInit = {}, token = TOKEN) {
		return fetch(`${(gbot as Gbot).api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
		});
	}

	async function trail(query = ""): Promise<{ events: AuditEvent[]; head: { seq: number; hash: string } }> {
		const response = await api(`/v1/audit${query}`);
		expect(response.status).toBe(200);
		return (await response.json()) as { events: AuditEvent[]; head: { seq: number; hash: string } };
	}

	it("records who changed the agent's definition, from what to what, in a chain that checks out", async () => {
		await start();
		expect(await trail()).toEqual({ events: [], head: { seq: 0, hash: AUDIT_GENESIS } });

		const put = await api("/v1/definition", {
			method: "PUT",
			headers: { "x-gbot-actor": "staff:17" },
			body: JSON.stringify({ instructions: NEW, label: "release-8" }),
		});
		expect(put.status).toBe(200);
		expect((await api("/v1/definition", { method: "DELETE" }, MARCO)).status).toBe(200);
		// A change that changes nothing is not an event.
		expect((await api("/v1/definition", { method: "DELETE" })).status).toBe(200);

		const { events, head } = await trail();
		expect(events).toHaveLength(2);
		const [first, second] = events as [AuditEvent, AuditEvent];
		expect(first).toMatchObject({
			seq: 1,
			type: "definition.changed",
			actor: "server",
			onBehalfOf: "staff:17",
			prev: AUDIT_GENESIS,
			data: {
				from: { revision: definitionRevision(echo.model, OLD) },
				to: {
					revision: definitionRevision(echo.model, NEW),
					label: "release-8",
					model: `${echo.model.provider}/${echo.model.modelId}`,
				},
				source: "api",
				conversations: 2,
			},
		});
		expect(Date.parse(first.at)).toBeGreaterThan(Date.now() - 60_000);
		expect(second).toMatchObject({
			seq: 2,
			actor: "user:marco",
			prev: first.hash,
			data: {
				from: { label: "release-8" },
				to: { revision: definitionRevision(echo.model, OLD) },
				source: "config",
			},
		});
		expect(second.onBehalfOf).toBeUndefined();
		expect(head).toEqual({ seq: 2, hash: second.hash });
		// The instructions themselves are not in the trail: the revision names them.
		expect(JSON.stringify(events)).not.toContain(NEW);

		// The hash is what the manual says: SHA-256 of `prev`, a line feed, and the event's canonical JSON.
		const { prev, hash, ...body } = first;
		expect(
			createHash("sha256")
				.update(`${prev}\n${canonicalJson(body)}`)
				.digest("hex"),
		).toBe(hash);
		expect(canonicalJson({ b: 1, a: [{ d: null, c: "x" }] })).toBe('{"a":[{"c":"x","d":null}],"b":1}');
		expect(verifyAuditChain(events)).toEqual({ ok: true, events: 2, head });
		expect(await (await api("/v1/audit/verify")).json()).toEqual({ ok: true, events: 2, head });

		// Pages, and who may read.
		expect((await trail("?after=1&limit=1")).events.map((event) => event.seq)).toEqual([2]);
		expect((await api("/v1/audit?limit=0")).status).toBe(400);
		expect((await api("/v1/audit", {}, ANN)).status).toBe(403);
		expect((await api("/v1/audit", {}, MARCO)).status).toBe(200);
	});

	it("records each erasure in numbers, and keeps the trail when a conversation is erased", async () => {
		await start();
		const id = (gbot as Gbot).router.accept({ channel: "test", user: "ann", text: `my card is ${SECRET}` });
		expect(await (gbot as Gbot).router.wait(id)).toMatchObject({ status: "done" });
		await api("/v1/definition", { method: "PUT", body: JSON.stringify({ label: "before" }) });
		const old = Number(((gbot as Gbot).users as UserConversations).conversation("ann").id);

		const erased = await api("/v1/users/ann/conversation", {
			method: "DELETE",
			headers: { "x-gbot-actor": "privacy request 2026-0042\n" },
		});
		expect(erased.status).toBe(200);
		const { events, head } = await trail();
		expect(events.map((event) => event.type)).toEqual([
			"definition.changed",
			"conversation.erasure_started",
			"conversation.erased",
		]);
		expect(events[1]).toMatchObject({
			actor: "server",
			onBehalfOf: "privacy request 2026-0042",
			data: { user: "ann", reason: "request", conversation: old },
		});
		expect(events[2]).toMatchObject({
			actor: "server",
			onBehalfOf: "privacy request 2026-0042",
			data: { user: "ann", reason: "request", conversations: [old], erased: { conversations: 1, submissions: 1 } },
		});
		expect(((events[2] as AuditEvent).data.erased as { entries: number }).entries).toBeGreaterThan(1);
		expect(JSON.stringify(events)).not.toContain(SECRET);
		expect(await (gbot as Gbot).host.audit.verify()).toEqual({ ok: true, events: 3, head });

		// The trail is there after a restart, and a definition the config changed meanwhile is in it.
		await (gbot as Gbot).close();
		await start(NEW);
		const after = await trail();
		expect(after.events.slice(0, 3)).toEqual(events);
		expect(after.events[3]).toMatchObject({
			seq: 4,
			type: "definition.changed",
			actor: "config",
			data: { to: { revision: definitionRevision(echo.model, NEW) }, source: "config" },
		});
		expect(await (gbot as Gbot).host.audit.verify()).toMatchObject({ ok: true, events: 4 });
	});

	it("says who finished an erasure that was cut off", async () => {
		await start();
		const users = (gbot as Gbot).users as UserConversations;
		const host = (gbot as Gbot).host;
		// As an erasure begins: the user has a new conversation, and the trail says so in the same commit.
		await users.replace("ann", undefined, (tx, conversation) =>
			host.audit.record(tx, {
				type: "conversation.erasure_started",
				actor: "server",
				data: { user: "ann", reason: "request", conversation: Number(conversation.id) },
			}),
		);
		await (gbot as Gbot).close();
		await start();
		const { events } = await trail();
		expect(events.map((event) => [event.type, event.actor])).toEqual([
			["conversation.erasure_started", "server"],
			["conversation.erased", "recovery"],
		]);
		expect(events[1]?.data).toMatchObject({ user: "ann", reason: "recovery", erased: { conversations: 1 } });
	});

	it("finds an event that was changed, removed or put in", async () => {
		await start();
		const host = (gbot as Gbot).host;
		for (const label of ["a", "b", "c"]) await host.redefine({ label }, { actor: "program" });
		const events = await host.audit.events();
		expect(events.map((event) => event.actor)).toEqual(["program", "program", "program"]);
		const [first, second, third] = events as [AuditEvent, AuditEvent, AuditEvent];
		const check = (list: AuditEvent[]): AuditVerdict => verifyAuditChain(list);
		expect(check(events)).toMatchObject({ ok: true, events: 3 });
		const changed = { ...second, data: { ...second.data, source: "config" } };
		expect(check([first, changed, third])).toMatchObject({ ok: false, brokenAt: 2, events: 1 });
		expect(check([first, third])).toMatchObject({ ok: false, brokenAt: 3, problem: "event 2 is missing" });
		expect(check([first, { ...second, actor: "user:eve" }, third])).toMatchObject({ ok: false, brokenAt: 2 });
		expect(check([second, third])).toMatchObject({ ok: false, brokenAt: 2 });
		// A later part of the chain checks out from the event it continues after.
		expect(verifyAuditChain([second, third], { seq: 1, hash: first.hash })).toMatchObject({ ok: true, events: 2 });
	});
});
