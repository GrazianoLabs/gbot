// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Reinforcement learning with verifiable rewards (RLVR), planned offline. An eval suite runs four samples of an open
// model (scripted here) on a task that needs a tool; its graders give each sample a reward. Grouped by request, the
// rewards give GRPO's advantages (which samples beat their group). The verified sample becomes RLVR tasks, one per
// step: the conversation so far, and the tool call or answer a new completion is checked against. gbot's verifier
// (training/python/rlvr.py) scores some completions the way the trainer will, and training/round.sh, with --dry-run,
// prints the round: push the tasks, run GRPO from an SFT round's model, merge, convert and serve. The same rollouts
// give the SFT (rejection sampling) and DPO data too. See training/README.md.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import {
	answerIncludes,
	defineSuite,
	preferencePairs,
	type Rollout,
	rewardGroups,
	rlvrTasks,
	runSuite,
	sftExamples,
	toolCalled,
} from "@gbot/server";
import { Type } from "typebox";

const exec = promisify(execFile);
const training = join(import.meta.dirname, "..", "..", "..", "training");
const model = { provider: "local", modelId: "qwen3.5-9b" };

const weather = defineTool({
	name: "weather",
	description: "Today's weather in a city.",
	parameters: Type.Object({ city: Type.String() }),
	replay: "safe",
	execute: async ({ city }) => ({
		output: [{ type: "text", text: /lisbon/i.test(city) ? "sunny, 24 °C" : "cloudy, 12 °C" }],
	}),
});

const suite = defineSuite({
	name: "forecast",
	agent: defineAgent({
		name: "forecaster",
		model,
		instructions: "Look the weather up with the weather tool before you answer. Answer in one sentence.",
		tools: [weather],
	}),
	cases: [
		{
			id: "lisbon",
			input: "What's the weather in Lisbon today?",
			// The reward is checkable: the right tool with the right city, and the answer it returned.
			graders: [toolCalled("weather", { args: { city: /lisbon/i } }), answerIncludes("sunny")],
		},
	],
});

// Four samples: right, a lucky guess with no lookup, right again, and the wrong city.
const samples: { city?: string; answer: string }[] = [
	{ city: "Lisbon", answer: "It is sunny in Lisbon, 24 °C." },
	{ answer: "Probably sunny, it usually is." },
	{ city: "Lisbon", answer: "It is sunny and 24 °C in Lisbon." },
	{ city: "Porto", answer: "Cloudy, 12 °C." },
];
let sample = -1;
const step = (context: Context) => {
	const looked = context.messages.some((message) => message.role === "toolResult");
	if (!looked) sample += 1;
	const plan = samples[sample] as (typeof samples)[number];
	if (plan.city !== undefined && !looked)
		return fauxAssistantMessage(fauxToolCall("weather", { city: plan.city }), { stopReason: "toolUse" });
	return fauxAssistantMessage(plan.answer);
};
const faux = fauxProvider({ provider: "local", models: [{ id: model.modelId }] });
faux.setResponses(Array.from({ length: 7 }, () => step));
const models = createModels();
models.setProvider(faux.provider);

const dir = await mkdtemp(join(tmpdir(), "gbot-rlvr-"));
try {
	const result = await runSuite(suite, { models, k: 4, concurrency: 1, outDir: dir });
	const rollouts = (await readFile(join(result.dir as string, "rollouts.jsonl"), "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Rollout);

	for (const group of rewardGroups(rollouts)) {
		const fixed = (values: readonly number[]) => values.map((v) => v.toFixed(2)).join(", ");
		console.log(`"${group.request.join(" / ")}": rewards ${fixed(group.rewards)}, mean ${group.mean.toFixed(2)}`);
		console.log(`  advantages ${fixed(group.advantages)}`);
	}

	const tasks = rlvrTasks(rollouts);
	const file = join(dir, "rlvr.jsonl");
	await writeFile(file, tasks.map((task) => `${JSON.stringify(task)}\n`).join(""));
	console.log(`${tasks.length} RLVR tasks from the verified sample (pass rate ${tasks[0]?.metadata.pass_rate}):`);
	for (const task of tasks)
		console.log(
			`  step ${task.metadata.step}: ${task.messages.length} messages -> ${JSON.stringify(task.reference)}`,
		);
	console.log(`also: ${sftExamples(rollouts, 0.8).length} SFT examples, ${preferencePairs(rollouts).length} DPO pair`);

	// What the trainer's reward function gives completions of the first task, as the model writes tool calls.
	const call = (city: string) =>
		`<tool_call>\n<function=weather>\n<parameter=city>\n${city}\n</parameter>\n</function>\n</tool_call>`;
	const candidates = [call("Lisbon"), call("lisbon "), call("Porto"), "It is sunny."];
	const first = join(dir, "first.jsonl");
	await writeFile(first, candidates.map(() => `${JSON.stringify(tasks[0])}\n`).join(""));
	const completions = join(dir, "completions.jsonl");
	await writeFile(completions, candidates.map((completion) => `${JSON.stringify({ completion })}\n`).join(""));
	const scored = await exec("python3", ["-B", join(training, "python", "rlvr.py"), "score", first, completions]);
	const scores = scored.stdout.trim().split("\n");
	candidates.forEach((candidate, i) => {
		const shown = candidate.startsWith("<tool_call>")
			? `weather(${JSON.stringify(candidate.split("\n")[3])})`
			: candidate;
		console.log(`verifier: ${shown} scores ${scores[i]}`);
	});

	const env = { ...process.env, GBOT_TRAIN_HOST: "marco@gpu-box" };
	const round = async (...args: string[]) =>
		(await exec("bash", [join(training, "round.sh"), "--dry-run", ...args], { env })).stdout;
	const lines = (text: string, pattern: RegExp) =>
		text
			.split("\n")
			.filter((line) => pattern.test(line))
			.map((line) => `  ${line.trim()}`)
			.join("\n");
	console.log(`push:\n${lines(await round("push", file, "forecast"), /copy .*rlvr/)}`);
	console.log(`grpo:\n${lines(await round("grpo", "g1", "forecast", "r1"), /nohup|--group|round.sh merge/)}`);
	console.log(`merge:\n${lines(await round("merge", "g1", "r1"), /train\.py merge/)}`);
	console.log(`convert:\n${lines(await round("convert", "g1"), /convert_hf_to_gguf/)}`);
} finally {
	await rm(dir, { recursive: true, force: true });
}
