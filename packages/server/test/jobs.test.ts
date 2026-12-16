// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { computerUse } from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { describe, expect, it } from "vitest";
import { configuredModels, DEFAULT_JOB_MODELS, resolveConfig, resolveJobModels } from "../src/index.ts";

const gpu = { provider: "gpu", modelId: "qwen3-14b" };
const agent = defineAgent({ name: "a", model: gpu, instructions: "" });
const providers = { gpu: { baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "qwen3-14b" }] } };

describe("a model per job", () => {
	it("uses each job's Claude default when it has a key, and the agent's model when not", async () => {
		const withClaude = createModels();
		withClaude.setProvider(
			fauxProvider({ provider: "anthropic", models: [{ id: "claude-haiku-5-5" }, { id: "claude-sonnet-5-5" }] })
				.provider,
		);
		expect(await resolveJobModels(withClaude, gpu)).toEqual(DEFAULT_JOB_MODELS);
		expect(await resolveJobModels(createModels(), gpu)).toEqual({
			helpers: gpu,
			compaction: gpu,
			reviewer: gpu,
			feedbackJudge: gpu,
		});
		const small = { provider: "gpu", modelId: "qwen3-4b" };
		expect(await resolveJobModels(createModels(), gpu, { reviewer: small })).toMatchObject({
			reviewer: small,
			helpers: gpu,
		});
	});

	it("checks the models a config sets for its jobs at start", async () => {
		const config = resolveConfig({
			providers,
			agent,
			models: { compaction: { provider: "gpu", modelId: "missing" } },
			review: { model: { provider: "nope", modelId: "x" } },
		});
		const error = (await configuredModels(config).catch((caught: Error) => caught)) as Error;
		expect(error.message).toContain("agent a models.compaction: gpu has no model missing");
		expect(error.message).toContain("agent a review.model: no provider nope");
	});

	it("rejects an unknown job", () => {
		expect(() => resolveConfig({ agent, models: { summarizer: gpu } as never })).toThrow(
			"models.summarizer is not a job; the jobs are helpers, compaction, reviewer, feedbackJudge",
		);
	});

	it("refuses computer use on a model that cannot read images", async () => {
		const desktop = defineAgent({ name: "d", model: gpu, instructions: "", extensions: [computerUse()] });
		await expect(configuredModels(resolveConfig({ providers, agent: desktop }))).rejects.toThrow(
			"agent d: computer use needs a model that reads images, and gpu/qwen3-14b does not",
		);
		const seeing = { gpu: { ...providers.gpu, models: [{ id: "qwen3-14b", images: true }] } };
		await expect(configuredModels(resolveConfig({ providers: seeing, agent: desktop }))).resolves.toBeDefined();
	});
});
