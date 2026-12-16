// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type Definition,
	definitionAt,
	definitionRevision,
	type Gbot,
	type MessageStatus,
	resolveConfig,
	startGbot,
} from "../src/index.ts";

const TOKEN = "test-token-0123456789";
const ANN = "ann-token-0123456789ab";
const OLD = "Answer as the old desk.";
const NEW = "Answer as the new desk.";

/** A model that says which model it is and repeats its instructions. */
function scriptedModels(): Models {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }, { id: "faux-2" }] });
	const respond = (context: { messages: unknown[] }, _options: unknown, _state: unknown, model: { id: string }) => {
		const sections = new Map<string, string>();
		for (const message of context.messages as { role: string; sections?: Record<string, string | null> }[]) {
			for (const [name, value] of Object.entries(message.sections ?? {})) {
				if (value === null) sections.delete(name);
				else sections.set(name, value);
			}
		}
		const instructions = /^<instructions>\n([\s\S]*)\n<\/instructions>$/.exec(sections.get("instructions") ?? "");
		return fauxAssistantMessage(`${model.id}: ${instructions?.[1] ?? "no instructions"}`);
	};
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([respond as never]);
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

describe("changing an agent while it runs", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-definition-"));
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
					agent: defineAgent({ name: "desk", model: { provider: "faux", modelId: "faux-1" }, instructions }),
					storage: dir,
					http: { listen: "127.0.0.1:0", token: TOKEN },
					router: { batchMs: 0 },
					memory: false,
					helpers: false,
					review: false,
					compaction: false,
					users: { marco: { role: "owner" }, ann: { role: "member", token: ANN } },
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

	async function ask(text: string, user = "marco"): Promise<MessageStatus & { status: "done" }> {
		const id = (gbot as Gbot).router.accept({ channel: "test", text, user });
		return (await (gbot as Gbot).router.wait(id)) as MessageStatus & { status: "done" };
	}

	it("reports the definition of every turn, and applies a new one to every user's conversation", async () => {
		await start();
		const before = (await (await api("/v1/definition")).json()) as Definition;
		const oldRevision = definitionRevision({ provider: "faux", modelId: "faux-1" }, OLD);
		expect(before).toMatchObject({
			revision: oldRevision,
			model: { provider: "faux", modelId: "faux-1" },
			instructions: OLD,
			source: "config",
		});
		expect(await ask("hello")).toMatchObject({ text: `faux-1: ${OLD}`, definition: { revision: oldRevision } });

		const changed = await api("/v1/definition", {
			method: "PUT",
			body: JSON.stringify({
				model: { provider: "faux", modelId: "faux-2" },
				instructions: NEW,
				label: "release-7",
			}),
		});
		expect(changed.status).toBe(200);
		const newRevision = definitionRevision({ provider: "faux", modelId: "faux-2" }, NEW);
		expect(await changed.json()).toMatchObject({ revision: newRevision, label: "release-7", source: "api" });
		expect(newRevision).not.toBe(oldRevision);
		for (const user of ["marco", "ann"]) {
			expect(await ask("hello again", user)).toEqual({
				id: expect.any(String),
				status: "done",
				text: `faux-2: ${NEW}`,
				definition: { revision: newRevision, label: "release-7" },
			});
		}

		// The rollouts name each turn's definition, read from the turn itself.
		const lines = (await (await api("/v1/rollouts")).text()).trim().split("\n");
		const definitions = lines.map((line) => (JSON.parse(line) as { gbot: { definition: unknown } }).gbot.definition);
		expect(definitions).toEqual([
			{ revision: oldRevision },
			{ revision: newRevision, label: "release-7" },
			{ revision: newRevision, label: "release-7" },
		]);
	});

	it("keeps a change across a restart, until the config's own definition changes", async () => {
		await start();
		await (gbot as Gbot).host.redefine({ instructions: NEW, label: "release-8" });
		await (gbot as Gbot).close();

		await start();
		const revision = definitionRevision({ provider: "faux", modelId: "faux-1" }, NEW);
		expect((gbot as Gbot).host.definition).toMatchObject({ revision, label: "release-8", source: "api" });
		expect(await ask("hello", "ann")).toMatchObject({ text: `faux-1: ${NEW}`, definition: { revision } });
		expect((gbot as Gbot).host.definitions).toHaveLength(2);
		await (gbot as Gbot).close();

		// The config now defines the agent differently: the config wins.
		await start("Answer as the newest desk.");
		expect((gbot as Gbot).host.definition).toMatchObject({ source: "config" });
		expect((gbot as Gbot).host.definition.label).toBeUndefined();
		expect(await ask("hello", "ann")).toMatchObject({ text: "faux-1: Answer as the newest desk." });
		expect((gbot as Gbot).host.definitions).toHaveLength(3);
	});

	it("goes back to the config's definition on DELETE", async () => {
		await start();
		await (gbot as Gbot).host.redefine({ instructions: null });
		expect(await ask("hello")).toMatchObject({ text: "faux-1: no instructions" });
		const back = (await (await api("/v1/definition", { method: "DELETE" })).json()) as Definition;
		expect(back).toMatchObject({ instructions: OLD, source: "config" });
		expect(await ask("hello")).toMatchObject({ text: `faux-1: ${OLD}` });
	});

	it("refuses a model that does not exist, a malformed change, and a user who is not an owner", async () => {
		await start();
		const missing = await api("/v1/definition", {
			method: "PUT",
			body: JSON.stringify({ model: { provider: "faux", modelId: "faux-9" } }),
		});
		expect(missing.status).toBe(400);
		expect(((await missing.json()) as { error: string }).error).toContain("faux has no model faux-9");
		const malformed = await api("/v1/definition", { method: "PUT", body: JSON.stringify({ tools: [] }) });
		expect(malformed.status).toBe(400);
		expect((gbot as Gbot).host.definition.source).toBe("config");
		expect((await api("/v1/definition", {}, ANN)).status).toBe(403);
	});

	it("marks a turn that began on an earlier definition", () => {
		const history = [
			{ revision: "a", at: 100 },
			{ revision: "b", label: "two", at: 200 },
		];
		expect(definitionAt(history, 50)).toBeUndefined();
		expect(definitionAt(history, 150, 120)).toEqual({ revision: "a" });
		expect(definitionAt(history, 250, 150)).toEqual({ revision: "b", label: "two", mixed: true });
		expect(definitionAt(history, 250, 210)).toEqual({ revision: "b", label: "two" });
	});
});
