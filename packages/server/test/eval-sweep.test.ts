// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { describe, expect, it } from "vitest";
import { answerIncludes, defineSuite, runSweep } from "../src/index.ts";

/** A faux model that answers "yes" when its instructions say so, else "no". */
function models() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const step = (context: Context) => fauxAssistantMessage(JSON.stringify(context).includes("Say yes.") ? "yes" : "no");
	const provider = new Proxy(faux.provider, {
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
	});
	const all = createModels();
	all.setProvider(provider);
	return all;
}

const suite = (name: string) =>
	defineSuite({
		name,
		agent: defineAgent({ name: "a", model: { provider: "faux", modelId: "m" }, instructions: "Say yes." }),
		cases: [{ id: "q", input: "Well?", graders: [answerIncludes("yes")] }],
		variants: { good: { instructions: "Say yes." }, bad: { instructions: "Say nothing." } },
	});

describe("eval sweeps", () => {
	it("reports every suite on every variant and gates a candidate against a baseline", async () => {
		const order: string[] = [];
		const passing = await runSweep([suite("one"), suite("two")], ["bad", "good"], {
			models: models(),
			gate: { baseline: "bad", candidate: "good" },
			beforeVariant: (name) => {
				order.push(name);
			},
		});
		expect(order).toEqual(["bad", "good"]);
		expect(passing.ok).toBe(true);
		expect(passing.report).toContain("| one | 0.000 | 1.000 |");
		expect(passing.report).toContain("| two | 0.000 | 1.000 |");
		expect(passing.report).toContain("Passed: good fell behind bad");

		const failing = await runSweep([suite("one")], ["good", "bad"], {
			models: models(),
			gate: { baseline: "good", candidate: "bad", maxDrop: 0.1 },
		});
		expect(failing.ok).toBe(false);
		expect(failing.report).toContain("Failed on 1 of 1 suites.");
		expect(failing.report).toMatch(/\| one \| mean reward fell from 1\.000 to 0\.000/);
		expect(failing.dir).toBeUndefined();

		await expect(
			runSweep([suite("one")], ["good"], { models: models(), gate: { baseline: "x", candidate: "good" } }),
		).rejects.toThrow(/not one of the variants/);
	});
});
