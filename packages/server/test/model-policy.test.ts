// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { expect, it } from "vitest";
import { configuredModels, type ModelPolicy, resolveConfig } from "../src/index.ts";
import { compilePolicy, scopedModels } from "../src/model-policy.ts";
import { startGbot } from "../src/serve.ts";

const primary = { provider: "gpu", modelId: "large" };
const small = { provider: "gpu", modelId: "small" };
const agent = defineAgent({
	name: "local",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions: "",
});
const providers = {
	gpu: {
		baseUrl: "http://127.0.0.1:1/v1",
		models: [
			{ id: "large", contextWindow: 32768, images: true },
			{ id: "small", contextWindow: 8192 },
		],
	},
};
const policy: ModelPolicy = {
	localProviders: ["gpu"],
	localOnly: true,
	openWeightsOnly: true,
	catalog: { large: { ...primary, openWeights: true, tools: true }, small: { ...small, openWeights: true } },
	routes: { primary: { order: ["large"], tools: true }, compaction: { order: ["small", "large"] } },
};

it("resolves ordered model aliases and keeps implicit defaults inside the policy", async () => {
	const config = resolveConfig({ agent, providers, modelPolicy: policy });
	const models = await configuredModels(config);
	const compiled = compilePolicy({ agent, modelPolicy: policy }, providers, models);
	expect(compiled.entry.model).toEqual(primary);
	expect(compiled.entry.models).toEqual({
		helpers: primary,
		compaction: small,
		reviewer: primary,
		feedbackJudge: primary,
	});
	expect(compiled.refs).toEqual([primary, small]);
});
it("validates even the last candidate and refuses hidden overrides", async () => {
	for (const route of [
		{ order: ["large", "small"], images: true },
		{ order: ["large", "small"], minContext: 16000 },
		{ order: ["large", "small"], tools: true },
		{ order: ["large", "missing"] },
		{ order: [] },
		{ order: ["large", "large"] },
	]) {
		const modelPolicy = { ...policy, routes: { primary: route } };
		await expect(async () => configuredModels(resolveConfig({ agent, providers, modelPolicy }))).rejects.toThrow(
			/modelPolicy/,
		);
	}
	expect(() => compilePolicy({ agent, modelPolicy: policy, review: { model: agent.model } }, providers)).toThrow(
		/conflicting/,
	);
	expect(() =>
		compilePolicy(
			{ agent, modelPolicy: policy, helpers: { profiles: { other: { model: agent.model } } } },
			providers,
		),
	).toThrow(/outside/);
});
it("checks provenance and ZDR before credentials are loaded", () => {
	const entry = { agent, modelPolicy: { ...policy, localOnly: false, requireZdr: true, localProviders: [] } };
	expect(() => compilePolicy(entry, providers)).toThrow(/ZDR/);
	expect(() =>
		compilePolicy(entry, { gpu: { openrouter: { routing: { zdr: true, data_collection: "deny" } } } }),
	).not.toThrow();
	expect(() =>
		compilePolicy({ agent, modelPolicy: { ...policy, catalog: { ...policy.catalog, small } } }, providers),
	).toThrow(/open-weight/);
	expect(() => compilePolicy({ agent, modelPolicy: { ...policy, localProviders: [] } }, providers)).toThrow(
		/not local/,
	);
});
it("blocks a direct stream outside this agent's policy without modifying a shared catalog", () => {
	const all = createModels();
	all.setProvider(fauxProvider({ provider: "anthropic", models: [{ id: "claude-haiku-5-5" }] }).provider);
	const restricted = scopedModels(all, [primary]);
	const denied = all.getModel("anthropic", "claude-haiku-5-5")!;
	expect(denied).toBeDefined();
	expect(restricted.getModel(denied.provider, denied.id)).toBeUndefined();
	expect(() => restricted.streamSimple(denied, { messages: [] })).toThrow(/outside approved/);
	expect(all.getModel(denied.provider, denied.id)).toBeDefined();
});

it("isolates two agents sharing one model catalog and rejects runtime changes to the other agent's model", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gbot-policy-"));
	const models = createModels();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "one" }, { id: "two" }] });
	models.setProvider(faux.provider);
	const agents = ["one", "two"].map((name) => ({
		agent: defineAgent({ name, instructions: "", model: agent.model }),
		modelPolicy: {
			catalog: { own: { provider: "faux", modelId: name, openWeights: true } },
			openWeightsOnly: true,
			routes: { primary: { order: ["own"] } },
		},
	}));
	const server = await startGbot(resolveConfig({ storage: dir, agents, http: { listen: "127.0.0.1:0" } }), { models });
	try {
		const [one, two] = server.agents;
		expect(one!.host.agent.model.modelId).toBe("one");
		expect(two!.host.agent.model.modelId).toBe("two");
		await expect(one!.host.redefine({ model: two!.host.agent.model })).rejects.toThrow(/two/);
		expect(one!.host.agent.model.modelId).toBe("one");
	} finally {
		await server.close();
		await rm(dir, { recursive: true, force: true });
	}
});

it("validates timer and turn route targets and time limits before startup", () => {
	const entry = { agent, routines: [{ name: "digest", everyTurns: 3, prompt: "Summarize." }] };
	const invalid: Partial<ModelPolicy>[] = [
		{ timeoutMs: 0 },
		{ timeoutMs: NaN },
		{ routines: { absent: { order: ["large"] } } },
		{ routines: { digest: { order: ["large", "unknown"] } } },
	];
	for (const spec of invalid) {
		expect(() => compilePolicy({ ...entry, modelPolicy: { ...policy, ...spec } }, providers)).toThrow(/modelPolicy/);
	}
});
