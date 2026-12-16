// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Training data for an open-weights model from gbot's eval rollouts. An eval suite runs four samples of one case on
// the open model and two on Claude; each sample's rollout carries its reward. The export then keeps only what the open
// model wrote (Anthropic's terms limit training other models on Claude's outputs), turns the good answers into SFT
// examples, and pairs a good and a bad answer to the same request for DPO. `gbot export --from <rollouts.jsonl>
// --sft` or `--dpo` does the same from the command line.
//
// Offline both models are scripted: the open model answers right every other time. Set GBOT_COMPAT_URL and
// GBOT_COMPAT_MODEL to sample a real OpenAI-compatible server (llama.cpp, vLLM, Ollama) instead.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import {
	answerIncludes,
	defineSuite,
	gbotModels,
	preferencePairs,
	type Rollout,
	runSuite,
	sftExamples,
	trainingRollouts,
} from "@gbot/server";

const server = process.env.GBOT_COMPAT_URL;
const openModel = { provider: "local", modelId: process.env.GBOT_COMPAT_MODEL ?? "qwen3.5-9b" };

const suite = defineSuite({
	name: "capitals",
	agent: defineAgent({
		name: "geographer",
		model: openModel,
		instructions: "Answer geography questions in one short sentence.",
	}),
	cases: [{ id: "australia", input: "What is the capital of Australia?", graders: [answerIncludes("Canberra")] }],
});

/** A scripted model that gives these answers in turn. */
function scripted(provider: string, modelId: string, answers: readonly string[]): Models {
	const faux = fauxProvider({ provider, models: [{ id: modelId }] });
	faux.setResponses(answers.map((answer) => fauxAssistantMessage(answer)));
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const out = await mkdtemp(join(tmpdir(), "gbot-training-"));
try {
	const local =
		server === undefined
			? scripted(openModel.provider, openModel.modelId, [
					"Canberra is the capital of Australia.",
					"Sydney is the capital of Australia.",
					"The capital is Canberra.",
					"It is Sydney.",
				])
			: await gbotModels({ providers: { local: { baseUrl: server, models: [{ id: openModel.modelId }] } } });
	const claude = scripted("anthropic", "claude-haiku-5-5", ["Canberra.", "Canberra, in the ACT."]);

	const rollouts: Rollout[] = [];
	for (const [models, model, k] of [
		[local, openModel, 4],
		[claude, { provider: "anthropic", modelId: "claude-haiku-5-5" }, 2],
	] as const) {
		const run = await runSuite(suite, { models, model, k, concurrency: 1, outDir: out });
		const lines = (await readFile(join(run.dir as string, "rollouts.jsonl"), "utf8")).trim().split("\n");
		rollouts.push(...lines.map((line) => JSON.parse(line) as Rollout));
		console.log(
			`${model.modelId}: ${run.summary.samples} samples, mean reward ${(run.summary.meanReward ?? 0).toFixed(2)}`,
		);
	}

	const { kept, leftOut } = trainingRollouts(rollouts);
	console.log(`training rollouts: ${kept.length} kept, ${leftOut} written by Claude left out`);

	const sft = sftExamples(kept, 0.8);
	console.log(`SFT examples: ${sft.length}`);
	for (const example of sft) console.log(`  ${JSON.stringify(example.messages.at(-1))}`);

	const pairs = preferencePairs(kept);
	console.log(`DPO pairs: ${pairs.length}`);
	for (const pair of pairs) {
		console.log(`  chosen ${JSON.stringify(pair.chosen.at(-1)?.content)} (${pair.metadata.chosen_reward})`);
		console.log(`  rejected ${JSON.stringify(pair.rejected.at(-1)?.content)} (${pair.metadata.rejected_reward})`);
	}
} finally {
	await rm(out, { recursive: true, force: true });
}
