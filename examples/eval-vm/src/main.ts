// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Evaluate an agent on clean machines (src/suite.ts): two cases, two samples each, every sample on its own copy of a
// machine prepared once, graded by commands run on that machine after the agent is done.
// Live: GBOT_FC=1 and ANTHROPIC_API_KEY on a host prepared by `infra/firecracker/setup.sh` (tools image; GBOT_FC_JAILER=1
// adds the jailer), Claude Haiku 5.5 unless GBOT_MODEL says otherwise. Otherwise a scripted model on testVm().
import { anthropicModels, runSuite } from "@gbot/server";
import suite, { fauxModels } from "./suite.ts";

const live = process.env.GBOT_FC === "1" && Boolean(process.env.ANTHROPIC_API_KEY);
const chosen = live ? { models: anthropicModels() } : fauxModels();
console.log(`machine: ${suite.machine?.name}; model: ${live ? suite.agent.model.modelId : "faux, scripted"}`);

const run = await runSuite(suite, {
	...chosen,
	k: 2,
	onResult: (result) => {
		const failed = result.grades.filter((grade) => !grade.pass).map((grade) => `${grade.grader}: ${grade.reason}`);
		const why = result.error ?? failed.join("; ");
		console.log(`${result.status} ${result.case} #${result.sample}${why ? ` (${why})` : ""}`);
	},
});
const { summary } = run;
console.log(
	`mean reward ${summary.meanReward?.toFixed(3)}, pass rate ${summary.passRate}, pass@2 ${summary.passAtK}, ` +
		`errors ${summary.errors}, cost $${summary.costUsd.toFixed(4)}, ${(summary.meanDurationMs / 1000).toFixed(1)} s per sample`,
);
for (const item of summary.perCase) console.log(`${item.case}: ${item.passed}/${item.samples} passed`);
if (summary.passRate !== 1) process.exitCode = 1;
