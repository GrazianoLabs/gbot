// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Evaluate an agent in a simulated world (src/suite.ts): a weekly routine over eight days of fake time, an email the
// owner approves after a simulated user gives the address, and one the owner's policy denies; two samples each.
// Live with ANTHROPIC_API_KEY: Claude Haiku 5.5 as the assistant (GBOT_MODEL picks another) and as the simulated
// user. Otherwise a scripted model plays both.
import { anthropicModels, runSuite } from "@gbot/server";
import suite, { fauxModels } from "./suite.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const chosen = live ? { models: anthropicModels() } : fauxModels();
console.log(`model: ${live ? suite.agent.model.modelId : "faux, scripted"}; world starts ${suite.world?.start}`);

const started = Date.now();
const run = await runSuite(suite, {
	...chosen,
	onResult: (result) => {
		const failed = result.grades.filter((grade) => !grade.pass).map((grade) => `${grade.grader}: ${grade.reason}`);
		const why = result.error ?? failed.join("; ");
		console.log(`${result.status} ${result.case} #${result.sample}${why ? ` (${why})` : ""}`);
	},
});
const { summary } = run;
console.log(
	`mean reward ${summary.meanReward?.toFixed(3)}, pass rate ${summary.passRate}, pass@2 ${summary.passAtK}, ` +
		`errors ${summary.errors}, cost $${summary.costUsd.toFixed(4)}, ` +
		`${((Date.now() - started) / 1000).toFixed(1)} s for ${summary.samples} samples`,
);
for (const item of summary.perCase) console.log(`${item.case}: ${item.passed}/${item.samples} passed`);
if (summary.passRate !== 1) process.exitCode = 1;
