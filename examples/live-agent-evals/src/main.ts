// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Evaluate the two live agents (src/mail-assistant.suite.ts and src/researcher.suite.ts): ten and fifteen cases, two samples
// per case, each sample hosted as `gbot serve` hosts it. Live with ANTHROPIC_API_KEY on Claude Haiku 5.5 (GBOT_MODEL
// picks another); otherwise each suite's scripted model plays its agent.
import { anthropicModels, runSuite } from "@gbot/server";
import mail, { fauxModels as mailFaux } from "./mail-assistant.suite.ts";
import researcher, { fauxModels as researcherFaux } from "./researcher.suite.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
console.log(`model: ${live ? mail.agent.model.modelId : "faux, scripted"}`);

let failed = false;
for (const [suite, faux] of [
	[mail, mailFaux],
	[researcher, researcherFaux],
] as const) {
	const run = await runSuite(suite, {
		...(live ? { models: anthropicModels() } : faux()),
		// Live runs keep their results and transcripts under .eval/ to read the answers of failed samples.
		...(live ? { outDir: ".eval" } : {}),
		onResult: (result) => {
			const misses = result.grades.filter((grade) => !grade.pass).map((grade) => `${grade.grader}: ${grade.reason}`);
			const why = result.error ?? misses.join("; ");
			console.log(`${suite.name}: ${result.status} ${result.case} #${result.sample}${why ? ` (${why})` : ""}`);
		},
	});
	const { summary } = run;
	console.log(
		`${suite.name}: mean reward ${summary.meanReward?.toFixed(3)}, pass rate ${summary.passRate}, ` +
			`pass@2 ${summary.passAtK}, errors ${summary.errors}, cost $${summary.costUsd.toFixed(4)}`,
	);
	for (const item of summary.perCase) console.log(`${suite.name} ${item.case}: ${item.passed}/${item.samples} passed`);
	if (summary.passRate !== 1) failed = true;
}
if (failed) process.exitCode = 1;
