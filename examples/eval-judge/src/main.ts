// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Evaluate a support agent with an LLM judge and a NeMo Gym verifier (src/suite.ts): three customer emails, two
// samples each. This starts gym/server.py, a resources server in Python, and grades each reply with its /verify too;
// without python3 the judge grades alone. Live with ANTHROPIC_API_KEY: Claude Haiku 5.5 answers (GBOT_MODEL picks
// another) and Claude Sonnet 5.5 judges. Offline a scripted agent promises one late refund it should not, and the
// scripted judge catches it.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { anthropicModels, runSuite } from "@gbot/server";

let gym: ChildProcess | undefined;
if (spawnSync("python3", ["--version"]).status === 0) {
	const script = fileURLToPath(new URL("../gym/server.py", import.meta.url));
	gym = spawn("python3", [script], { stdio: ["ignore", "pipe", "inherit"] });
	const port = await new Promise<string>((resolve, reject) => {
		gym?.stdout?.on("data", (chunk: Buffer) => {
			const found = /listening on (\d+)/.exec(chunk.toString());
			if (found) resolve(found[1] as string);
		});
		gym?.on("exit", (code) => reject(new Error(`gym/server.py exited with ${code}`)));
	});
	process.env.GBOT_GYM_URL = `http://127.0.0.1:${port}`;
	console.log(`gym server: ${process.env.GBOT_GYM_URL}`);
} else {
	console.log("python3 not found: the judge grades alone");
}

try {
	// Imported after GBOT_GYM_URL is set, since the suite reads it.
	const { default: suite, fauxModels } = await import("./suite.ts");
	const live = Boolean(process.env.ANTHROPIC_API_KEY);
	const chosen = live ? { models: anthropicModels() } : fauxModels();
	console.log(live ? `model: ${suite.agent.model.modelId}, judge claude-sonnet-5-5` : "model: faux, scripted");
	const run = await runSuite(suite, {
		...chosen,
		onResult: (result) => {
			const grades = result.grades.map((grade) => `${grade.grader} ${grade.score.toFixed(2)}`).join(", ");
			console.log(`${result.status} ${result.case} #${result.sample}: ${result.error ?? grades}`);
			for (const grade of result.grades.filter((item) => !item.pass)) console.log(`  ${grade.reason}`);
		},
	});
	const { summary } = run;
	console.log(
		`mean reward ${summary.meanReward?.toFixed(3)}, pass rate ${summary.passRate}, pass@2 ${summary.passAtK}, ` +
			`pass^2 ${summary.passHatK}, errors ${summary.errors}, agent $${summary.costUsd.toFixed(4)}, ` +
			`judge $${summary.graderCostUsd.toFixed(4)}`,
	);
	for (const item of summary.perCase) console.log(`${item.case}: ${item.passed}/${item.samples} passed`);
	if (summary.errors > 0) process.exitCode = 1;
} finally {
	gym?.kill();
}
