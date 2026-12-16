// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Gate an agent on a baseline, and compare variants (src/suite.ts): run the suite and compare it with the committed
// baseline.json, then run the `default` and `terse` variants side by side and gate `terse` too, which fails. Live
// with ANTHROPIC_API_KEY on Claude Haiku 5.5 (GBOT_MODEL picks another); offline a scripted model.
// `pnpm gate` does the first step with the CLI, and `pnpm variants` adds Sonnet 5.5 to the matrix (live only).
import { fileURLToPath } from "node:url";
import { anthropicModels, compareSummaries, loadSummary, runSuite, runVariants } from "@gbot/server";
import suite, { fauxModels } from "./suite.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const chosen = live ? { models: anthropicModels() } : fauxModels();
console.log(`model: ${live ? suite.agent.model.modelId : "faux, scripted"}`);
const baseline = await loadSummary(fileURLToPath(new URL("../baseline.json", import.meta.url)));

// 1. The suite as it is, against the baseline: the gate CI would run.
const run = await runSuite(suite, chosen);
const gate = compareSummaries(baseline, run.summary);
console.log(`\n${gate.report}`);
console.log(`gate: ${gate.ok ? "pass" : "FAIL"}`);

// 2. Two variants side by side, and the terse one against the same baseline.
const matrix = await runVariants(suite, ["default", "terse"], chosen);
console.log(`\n${matrix.report}`);
const terse = matrix.variants.find((item) => item.name === "terse")?.run.summary;
if (terse !== undefined) {
	const comparison = compareSummaries(baseline, terse);
	console.log(`terse against the baseline: ${comparison.ok ? "pass" : `FAIL: ${comparison.drops.join("; ")}`}`);
}
if (!gate.ok) process.exitCode = 1;
