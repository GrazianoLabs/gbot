// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Evaluate an agent: run the shop assistant's suite (src/suite.ts) twice per case, each sample on a fresh storage and
// working directory, grade it, and print the report; then write the suite as NeMo Gym JSONL and read it back.
// Offline the model is scripted and gets one basket wrong, so pass@2 and pass^2 differ. With ANTHROPIC_API_KEY it is
// Claude Haiku 5.5 (GBOT_MODEL picks another). `pnpm --filter @gbot/example-eval-basics eval` does the same with the CLI.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropicModels, casesFromGym, gymLines, runSuite } from "@gbot/server";
import suite, { fauxModels } from "./suite.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const chosen = live ? { models: anthropicModels() } : fauxModels();
console.log(live ? `model: ${suite.agent.model.modelId}` : "model: faux, scripted");

// The receipt case's grader is Python; leave the case out where there is no python3.
const python = spawnSync("python3", ["--version"]).status === 0;
if (!python) console.log("python3 not found: skipping receipt-file");

const out = await mkdtemp(join(tmpdir(), "gbot-eval-basics-"));
try {
	const run = await runSuite(suite, {
		...chosen,
		outDir: out,
		...(python ? {} : { only: ["prices", "chat"] }),
		onResult: (result) => console.log(`${result.status} ${result.case} #${result.sample}`),
	});
	console.log("");
	console.log(await readFile(join(run.dir as string, "report.md"), "utf8"));

	// Every rollout of a sample carries the sample's reward, ready for NeMo Gym or training.
	const rollouts = (await readFile(join(run.dir as string, "rollouts.jsonl"), "utf8")).trim().split("\n");
	const first = JSON.parse(rollouts[0] as string);
	console.log(
		`rollouts.jsonl: ${rollouts.length} lines; the first is ${first.gbot.eval.case} with reward ${first.reward}`,
	);

	// The same cases as NeMo Gym input JSONL, and back.
	const gym = gymLines(suite);
	const cases = await casesFromGym({ text: gym });
	console.log(`gym: ${gym.trim().split("\n").length} lines, read back as ${cases.map((item) => item.id).join(", ")}`);
} finally {
	await rm(out, { recursive: true, force: true });
}
