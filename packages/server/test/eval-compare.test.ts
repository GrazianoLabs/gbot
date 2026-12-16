// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	answerIncludes,
	compareSummaries,
	defineSuite,
	loadSummary,
	resolveVariant,
	runSuite,
	runVariants,
	type SuiteSummary,
} from "../src/index.ts";

/** Answers "Paris" unless the instructions ask for the continent; a second model always answers "Paris". */
function models() {
	const result = createModels();
	// One provider per model: a provider set again under the same name replaces the first.
	for (const [provider, id] of [
		["faux", "faux-1"],
		["other", "faux-2"],
	] as const) {
		const faux = fauxProvider({ provider, models: [{ id }] });
		const step = (context: Context) =>
			fauxAssistantMessage(
				id === "faux-1" && JSON.stringify(context).includes("Name only the continent.")
					? "Somewhere in Europe."
					: "Paris.",
			);
		result.setProvider(
			new Proxy(faux.provider, {
				get(target, key) {
					const value = Reflect.get(target, key);
					if (key === "stream" || key === "streamSimple") {
						return (...args: unknown[]) => {
							if (faux.getPendingResponseCount() === 0) faux.appendResponses([step]);
							return (value as (...a: unknown[]) => unknown).apply(target, args);
						};
					}
					return typeof value === "function" ? value.bind(target) : value;
				},
			}),
		);
	}
	return result;
}

const agent = defineAgent({ name: "geo", model: { provider: "faux", modelId: "faux-1" }, instructions: "Be exact." });
const suite = defineSuite({
	name: "geo",
	agent,
	variants: { vague: { instructions: "Name only the continent." } },
	cases: [
		{ id: "france", input: "Capital of France?", graders: [answerIncludes("Paris")] },
		{ id: "again", input: "Capital of France, again?", graders: [answerIncludes("Paris")] },
	],
});

function summary(meanReward: number, passRate: number, errors = 0): SuiteSummary {
	return {
		schema: "gbot-eval/1",
		suite: "geo",
		model: "faux/faux-1",
		k: 1,
		startedAt: "2026-11-03T00:00:00.000Z",
		endedAt: "2026-11-03T00:00:01.000Z",
		cases: 1,
		samples: 4,
		errors,
		meanReward,
		passRate,
		passAtK: passRate,
		passHatK: passRate,
		costUsd: 0,
		graderCostUsd: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheHitRate: null,
		toolCalls: 0,
		toolErrors: 0,
		compactions: 0,
		meanDurationMs: 1,
		perCase: [{ case: "france", samples: 4, passed: Math.round(passRate * 4), errors, meanReward }],
	};
}

describe("compareSummaries", () => {
	it("passes within the allowed drop and fails beyond it", () => {
		expect(compareSummaries(summary(0.9, 0.9), summary(0.86, 0.9)).ok).toBe(true);
		const fell = compareSummaries(summary(0.9, 0.9), summary(0.8, 0.75));
		expect(fell.ok).toBe(false);
		expect(fell.drops).toEqual([
			"mean reward fell from 0.900 to 0.800 (more than 0.05)",
			"pass rate fell from 0.900 to 0.750 (more than 0.05)",
		]);
		expect(fell.report).toContain("| france | 4/4 (0.900) | 3/4 (0.800) | -0.100 ▼ |");
		expect(compareSummaries(summary(0.9, 0.9), summary(0.8, 0.9), { maxDrop: 0.2 }).ok).toBe(true);
	});

	it("fails when errors appear", () => {
		const errored = compareSummaries(summary(1, 1), summary(1, 1, 1));
		expect(errored.ok).toBe(false);
		expect(errored.drops[0]).toBe("errors rose from 0/4 to 1/4");
	});
});

describe("variants", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-compare-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("reads a variant by name, else as a model", () => {
		expect(resolveVariant(suite, "vague")).toEqual({ instructions: "Name only the continent." });
		expect(resolveVariant(suite, "claude-sonnet-5-5")).toEqual({
			model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
		});
		expect(resolveVariant(suite, "other/faux-2")).toEqual({ model: { provider: "other", modelId: "faux-2" } });
	});

	it("runs each variant and reports them side by side", async () => {
		const matrix = await runVariants(suite, ["vague", "other/faux-2"], { models: models(), outDir: dir });
		const [vague, other] = matrix.variants;
		expect(vague?.run.summary).toMatchObject({ variant: "vague", model: "faux/faux-1", passRate: 0 });
		expect(other?.run.summary).toMatchObject({ variant: "other/faux-2", model: "other/faux-2", passRate: 1 });
		expect(matrix.report).toContain("| Metric | vague | other/faux-2 |");
		expect(matrix.report).toContain("| france | 0/1 (0.000) | 1/1 (1.000) |");
		expect(await readFile(join(matrix.dir as string, "matrix.md"), "utf8")).toBe(matrix.report);
	});

	it("gates a variant against a saved baseline", async () => {
		const base = await runSuite(suite, { models: models(), outDir: dir });
		const file = join(dir, "baseline.json");
		await writeFile(file, JSON.stringify(base.summary));
		const vague = await runSuite(suite, {
			models: models(),
			variant: { name: "vague", instructions: "Name only the continent." },
		});
		const comparison = compareSummaries(await loadSummary(file), vague.summary);
		expect(comparison.ok).toBe(false);
		expect(comparison.drops[0]).toBe("mean reward fell from 1.000 to 0.000 (more than 0.05)");
		expect((await loadSummary(base.dir as string)).meanReward).toBe(1);
	});
});
