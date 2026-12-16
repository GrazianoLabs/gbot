// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent, type Sampling } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type AuditEvent,
	checkSampling,
	type Definition,
	definitionRevision,
	type Gbot,
	gbotModels,
	type MessageStatus,
	type Rollout,
	resolveConfig,
	startGbot,
	validateSampling,
} from "../src/index.ts";

const TOKEN = "test-token-0123456789";
const ANN = "ann-token-0123456789ab";
const MODEL = { provider: "faux", modelId: "faux-1" };
const DESK = "Answer as the desk.";

/** A model that answers with the request options it was sent. */
function scriptedModels(): Models {
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1" }, { id: "faux-think", reasoning: true }],
	});
	const respond = (
		_context: unknown,
		options: { temperature?: number; maxTokens?: number; reasoning?: string; samplingParams?: unknown } | undefined,
	) =>
		fauxAssistantMessage(
			`temperature=${options?.temperature} maxTokens=${options?.maxTokens} reasoning=${options?.reasoning}`,
		);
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

describe("sampling settings", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-sampling-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(sampling?: Sampling, model = MODEL): Promise<Gbot> {
		gbot = await startGbot(
			resolveConfig(
				{
					agent: defineAgent({
						name: "desk",
						model,
						instructions: DESK,
						...(sampling === undefined ? {} : { sampling }),
					}),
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

	function api(path: string, init: RequestInit = {}) {
		return fetch(`${(gbot as Gbot).api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...init.headers },
		});
	}

	const put = (body: unknown) => api("/v1/definition", { method: "PUT", body: JSON.stringify(body) });

	async function ask(text: string, user = "marco"): Promise<MessageStatus & { status: "done" }> {
		const id = (gbot as Gbot).router.accept({ channel: "test", text, user });
		return (await (gbot as Gbot).router.wait(id)) as MessageStatus & { status: "done" };
	}

	async function rollouts(user?: string): Promise<Rollout[]> {
		const text = await (await api(`/v1/rollouts${user === undefined ? "" : `?user=${user}`}`)).text();
		return text
			.trim()
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as Rollout);
	}

	it("sends the config's settings with every request, and names them in the definition, the rollout and the audit trail", async () => {
		const sampling = { temperature: 0, maxTokens: 500 };
		await start(sampling);
		const revision = definitionRevision(MODEL, DESK, sampling);
		expect(revision).not.toBe(definitionRevision(MODEL, DESK));
		expect((await (await api("/v1/definition")).json()) as Definition).toMatchObject({ revision, sampling });

		expect(await ask("hello")).toMatchObject({
			text: "temperature=0 maxTokens=500 reasoning=undefined",
			definition: { revision },
		});
		expect((await ask("hello", "ann")).text).toBe("temperature=0 maxTokens=500 reasoning=undefined");

		for (const user of ["marco", "ann"]) {
			const [rollout] = await rollouts(user);
			expect(rollout?.gbot.sampling).toEqual(sampling);
			expect(rollout?.gbot.definition).toEqual({ revision });
			expect(rollout?.responses_create_params).toMatchObject({ temperature: 0, max_output_tokens: 500 });
		}

		const { events } = (await (await api("/v1/audit")).json()) as { events: AuditEvent[] };
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: "definition.changed",
			actor: "config",
			data: { to: { revision, sampling, model: "faux/faux-1" }, source: "config" },
		});

		// The same config at the next start changes nothing and writes nothing.
		await gbot?.close();
		await start(sampling);
		expect(((await (await api("/v1/audit")).json()) as { events: AuditEvent[] }).events).toHaveLength(1);
		expect((await ask("again")).text).toBe("temperature=0 maxTokens=500 reasoning=undefined");
	});

	it("changes the settings of a running agent, and every turn's rollout keeps the ones it ran with", async () => {
		await start();
		const plain = definitionRevision(MODEL, DESK);
		expect((await ask("one")).text).toBe("temperature=undefined maxTokens=undefined reasoning=undefined");

		const changed = (await (await put({ sampling: { temperature: 0.7 }, label: "warm" })).json()) as Definition;
		const warm = definitionRevision(MODEL, DESK, { temperature: 0.7 });
		expect(changed).toMatchObject({ revision: warm, label: "warm", sampling: { temperature: 0.7 }, source: "api" });
		expect(await ask("two")).toMatchObject({
			text: "temperature=0.7 maxTokens=undefined reasoning=undefined",
			definition: { revision: warm, label: "warm" },
		});
		expect((await ask("two", "ann")).text).toBe("temperature=0.7 maxTokens=undefined reasoning=undefined");

		// The settings hold across a restart, and so does what each stored turn says it ran with.
		await gbot?.close();
		await start();
		expect((await ask("three")).text).toBe("temperature=0.7 maxTokens=undefined reasoning=undefined");

		// `sampling` replaces the settings as a whole, and `null` removes them.
		await put({ sampling: { maxTokens: 64 } });
		expect((await ask("four")).text).toBe("temperature=undefined maxTokens=64 reasoning=undefined");
		expect(((await (await put({ sampling: null, label: null })).json()) as Definition).sampling).toBeUndefined();
		expect(await ask("five")).toMatchObject({
			text: "temperature=undefined maxTokens=undefined reasoning=undefined",
			definition: { revision: plain },
		});

		const turns = await rollouts("marco");
		expect(turns.map((turn) => turn.gbot.sampling)).toEqual([
			undefined,
			{ temperature: 0.7 },
			{ temperature: 0.7 },
			{ maxTokens: 64 },
			undefined,
		]);
		expect(turns.map((turn) => turn.gbot.definition?.revision)).toEqual([
			plain,
			warm,
			warm,
			definitionRevision(MODEL, DESK, { maxTokens: 64 }),
			plain,
		]);
		expect(turns[1]?.gbot.definition?.label).toBe("warm");
		expect(turns[1]?.responses_create_params.temperature).toBe(0.7);
		expect(turns[0]?.responses_create_params).not.toHaveProperty("temperature");
		// Ann's conversation had the settings from the same commit.
		expect((await rollouts("ann")).map((turn) => turn.gbot.sampling)).toEqual([{ temperature: 0.7 }]);

		const { events } = (await (await api("/v1/audit")).json()) as { events: AuditEvent[] };
		expect(events.map((event) => (event.data.to as { sampling?: unknown }).sampling)).toEqual([
			{ temperature: 0.7 },
			{ maxTokens: 64 },
			undefined,
		]);
	});

	it("sets how much the model thinks, and says so for each request", async () => {
		const think = { provider: "faux", modelId: "faux-think" };
		await start({ thinkingLevel: "high" }, think);
		expect((await ask("hello")).text).toBe("temperature=undefined maxTokens=undefined reasoning=high");
		const [rollout] = await rollouts("marco");
		expect(rollout?.gbot.sampling).toEqual({ thinkingLevel: "high" });
		expect(rollout?.gbot.definition?.revision).toBe(definitionRevision(think, DESK, { thinkingLevel: "high" }));

		await put({ sampling: null });
		expect((await ask("hello")).text).toBe("temperature=undefined maxTokens=undefined reasoning=undefined");
	});

	it("refuses settings that are not ones, or that the model would not get", async () => {
		await start();
		for (const [sampling, problem] of [
			[{ temperature: 3 }, "temperature must be a number from 0 to 2"],
			[{ maxTokens: 0 }, "maxTokens must be a positive whole number"],
			[{ thinkingLevel: "huge" }, "thinkingLevel must be one of"],
			[{ top_p: 0.5 }, "not `top_p`"],
			[{ params: { top_p: [1] } }, "params.top_p must be"],
			[{ params: { top_p: 0.5 } }, "OpenAI-compatible API, and faux/faux-1 is not one"],
			[{ thinkingLevel: "high" }, "faux/faux-1 does not think"],
		] as const) {
			const response = await put({ sampling });
			expect(response.status).toBe(400);
			expect(((await response.json()) as { error: string }).error).toContain(problem);
		}
		expect(((await (await api("/v1/definition")).json()) as Definition).sampling).toBeUndefined();
		expect(() => validateSampling([])).toThrow("must be an object");

		// The catalog says which Claude models take a temperature.
		const catalog = await gbotModels();
		const claude = (modelId: string) => ({ provider: "anthropic", modelId });
		expect(() => checkSampling(catalog, claude("claude-sonnet-5-5"), { temperature: 0 }, "desk")).toThrow(
			"anthropic/claude-sonnet-5-5 takes no `temperature`",
		);
		expect(() => checkSampling(catalog, claude("claude-haiku-5-5"), { temperature: 0 }, "desk")).toThrow(
			"takes no `temperature`",
		);
		expect(() => checkSampling(catalog, claude("claude-sonnet-4-5"), { temperature: 0 }, "desk")).not.toThrow();
		expect(() =>
			checkSampling(catalog, claude("claude-sonnet-4-5"), { temperature: 0, thinkingLevel: "high" }, "desk"),
		).toThrow("takes no `temperature` while it thinks");
		expect(() =>
			checkSampling(catalog, claude("claude-sonnet-5-5"), { thinkingLevel: "low", maxTokens: 2000 }, "desk"),
		).not.toThrow();
		expect(() => checkSampling(catalog, claude("claude-sonnet-5-5"), { thinkingLevel: "off" }, "desk")).toThrow(
			"has no thinking level `off`",
		);
	});

	it("refuses a config whose model would not get its settings", async () => {
		await expect(start({ params: { seed: 7 } })).rejects.toThrow("OpenAI-compatible API");
	});
});
