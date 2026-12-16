// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Run a durability eval (src/suite.ts): each sample runs in a child process that is SIGKILLed at random points, right
// after a storage commit or a side effect, and restarted on the same storage until it finishes; then it is graded.
// The replay-safe `charge` tool survives; `send_invoice`, wrongly marked replay-safe, sends twice when a kill lands
// right after it sent. Live with ANTHROPIC_API_KEY on Claude Haiku 5.5; otherwise a scripted model. The seed fixes the
// kill points, so a run can be repeated; GBOT_CHAOS_SEED picks another.
import { fileURLToPath } from "node:url";
import { runChaos } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const seed = Number(process.env.GBOT_CHAOS_SEED ?? 60);
console.log(`model: ${live ? "claude-haiku-5-5" : "faux, scripted"}; seed ${seed}`);

const run = await runChaos(fileURLToPath(new URL("./suite.ts", import.meta.url)), {
	faux: !live,
	kills: 3,
	events: 16,
	seed,
	onResult: (result) => {
		const effects = result.grades.find((grade) => grade.grader === "effects once");
		console.log(`${result.status} ${result.case} #${result.sample}: ${result.error ?? effects?.reason}`);
	},
});
const { summary } = run;
console.log(
	`kills ${run.kills}, pass rate ${summary.passRate}, errors ${summary.errors}, cost $${summary.costUsd.toFixed(4)}`,
);
for (const item of summary.perCase) console.log(`${item.case}: ${item.passed}/${item.samples} passed`);
