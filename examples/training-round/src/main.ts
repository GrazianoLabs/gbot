// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// One fine-tuning round, planned offline. An eval suite runs four samples of an open model (scripted here); the turns
// that scored well become SFT data in the chat shape the trainer's prep step reads (a system message first, a
// session_id per conversation); then training/round.sh, with --dry-run, prints what each step of the round would run
// on the GPU machine with gbot's trainer (training/python, copied there first): copy the data, render it, train a
// LoRA, pick and merge the best checkpoint, convert to GGUF, and serve it on port 8002. Without --dry-run each GPU step
// also needs --yes. GBOT_TRAIN_PROFILE trains another model family (here NVIDIA's Nemotron 3 Nano 4B, whose baseline
// `convert baseline` makes from its Hugging Face weights), and GBOT_TRAIN_HOST=local runs the round on the GPU machine
// itself, from a gbot checkout there. The rlvr-round example goes on from here with RL. See training/README.md.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { answerIncludes, defineSuite, type Rollout, runSuite, sftExamples, trainingStats } from "@gbot/server";

const run = promisify(execFile);
const round = join(import.meta.dirname, "..", "..", "..", "training", "round.sh");
const model = { provider: "local", modelId: "qwen3.5-9b" };

const suite = defineSuite({
	name: "capitals",
	agent: defineAgent({ name: "geographer", model, instructions: "Answer geography questions in one short sentence." }),
	cases: [{ id: "australia", input: "What is the capital of Australia?", graders: [answerIncludes("Canberra")] }],
});

const faux = fauxProvider({ provider: "local", models: [{ id: model.modelId }] });
faux.setResponses(
	["Canberra is the capital.", "Sydney.", "It is Canberra.", "Sydney, I think."].map((text) =>
		fauxAssistantMessage(text),
	),
);
const models = createModels();
models.setProvider(faux.provider);

const dir = await mkdtemp(join(tmpdir(), "gbot-round-"));
try {
	const result = await runSuite(suite, { models, k: 4, concurrency: 1, outDir: dir });
	const { readFile } = await import("node:fs/promises");
	const rollouts = (await readFile(join(result.dir as string, "rollouts.jsonl"), "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Rollout);
	const examples = sftExamples(rollouts, 0.8);
	const file = join(dir, "sft.jsonl");
	await writeFile(file, examples.map((example) => `${JSON.stringify(example)}\n`).join(""));
	console.log(`${trainingStats(examples).examples} SFT examples of ${rollouts.length} samples`);
	console.log(
		`first message: ${examples[0]?.messages[0]?.role}; session_ids: ${examples.map((e) => e.metadata.session_id).join(", ")}`,
	);

	const env = { ...process.env, GBOT_TRAIN_HOST: "marco@gpu-box" };
	const step = async (...args: string[]) => (await run("bash", [round, "--dry-run", ...args], { env })).stdout;
	const lines = (text: string, pattern: RegExp) =>
		text
			.split("\n")
			.filter((line) => pattern.test(line))
			.map((line) => `  ${line.trim()}`)
			.join("\n");
	console.log(`push:\n${lines(await step("push", file, "capitals"), /copy/)}`);
	console.log(`prep:\n${lines(await step("prep", "capitals"), /copy training|prep\.py/)}`);
	console.log(`train:\n${lines(await step("train", "r1", "capitals"), /train\.py train|nvidia-smi --query-compute/)}`);
	console.log(`pick:\n${lines(await step("pick", "r1", "capitals"), /train\.py pick/)}`);
	console.log(`convert:\n${lines(await step("convert", "r1"), /convert_hf_to_gguf/)}`);
	console.log(`serve:\n${lines(await step("serve", "r1"), /llama-server -m|gbot: local/)}`);
	const nemotron = { ...env, GBOT_TRAIN_PROFILE: "nemotron-3-nano-4b" };
	const other = async (...args: string[]) =>
		(await run("bash", [round, "--dry-run", ...args], { env: nemotron })).stdout;
	console.log(`nemotron prep:\n${lines(await other("prep", "capitals"), /prep\.py|wc -l/)}`);
	console.log(`nemotron baseline:\n${lines(await other("convert", "baseline"), /snapshot_download|--outfile/)}`);
	const here = (
		await run("bash", [round, "--dry-run", "prep", "capitals"], { env: { ...env, GBOT_TRAIN_HOST: "local" } })
	).stdout;
	console.log(`on the GPU machine itself:\n${lines(here, /^--- on|prep\.py/)}`);
	const refused = await run("bash", [round, "train", "r1", "capitals"], { env }).catch(
		(error) => error as { stderr: string },
	);
	console.log(`without --dry-run or --yes: ${(refused as { stderr: string }).stderr.trim()}`);
} finally {
	await rm(dir, { recursive: true, force: true });
}
