// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Replaying live traffic to teacher models. A shop's assistant answers its owner three times on Claude Haiku 5.5; the
// owner says nothing about the answers. `replaySuite()` turns those live requests into eval cases, and the run answers
// each of them again on two teachers, two samples each, with an LLM judge scoring every answer. The judged answers
// become SFT data for an open-weights model: three live requests give up to twelve examples. `gbot eval replay
// --variants claude-sonnet-5-5,openai/gpt-5.4-mini --k 2`, then `gbot export --from <run>/rollouts.jsonl --sft
// --include-model 'claude-*'`, do the same from the command line.
//
// Live with ANTHROPIC_API_KEY (and OPENAI_API_KEY for the second teacher), on Haiku 5.5 for the agent and the judge
// and Sonnet 5.5 as a teacher; otherwise scripted models.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	exportAgentRollouts,
	gbotModels,
	type Rollout,
	replaySuite,
	resolveConfig,
	runVariants,
	sftExamples,
	startGbot,
	trainingRollouts,
	trainingStats,
} from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const judgeModel = { provider: "anthropic", modelId: "claude-haiku-5-5" };
const teachers =
	live && process.env.OPENAI_API_KEY ? ["claude-sonnet-5-5", "openai/gpt-5.4-mini"] : ["claude-sonnet-5-5"];
if (!live) teachers.push("openai/gpt-5.4-mini");

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

/**
 * Offline: every model answers from the shop's hours, except that GPT gets stamps wrong; the judge (as Haiku) gives
 * 1 to an answer with hours or stamps in it and 0.2 to the rest.
 */
function offlineModels(): Models {
	const answer = (wrongAboutStamps: boolean) => (context: Context) => {
		const asked = text(context.messages.at(-1)?.content);
		// The judge reads each message and answer; the last answer is the one the case replays.
		const judged = [...asked.matchAll(/## The agent's answer[^\n]*\n\n(.*)/g)].at(-1)?.[1];
		if (judged !== undefined) {
			const score = /\d\d:\d\d|sells stamps/.test(judged) ? 1 : 0.2;
			return fauxAssistantMessage(
				JSON.stringify({ criteria: [{ name: "rubric", score, reason: `scored ${score}` }] }),
			);
		}
		if (asked.includes("stamps"))
			return fauxAssistantMessage(wrongAboutStamps ? "We do not." : "Yes, the shop sells stamps.");
		if (asked.includes("Saturday")) return fauxAssistantMessage("On Saturdays it opens 08:00 to 20:00.");
		return fauxAssistantMessage("On Sundays it opens at 10:00 and closes at 16:00.");
	};
	const models = createModels();
	for (const [provider, ids, wrong] of [
		["anthropic", ["claude-haiku-5-5", "claude-sonnet-5-5"], false],
		["openai", ["gpt-5.4-mini"], true],
	] as const) {
		const faux = fauxProvider({ provider, models: ids.map((id) => ({ id })) });
		const step = answer(wrong);
		models.setProvider(
			new Proxy(faux.provider, {
				get(target, key) {
					const value = Reflect.get(target, key);
					if (key === "stream" || key === "streamSimple") {
						return (...args: unknown[]) => {
							if (faux.getPendingResponseCount() === 0) faux.appendResponses([step]);
							return (value as (...a: unknown[]) => unknown).apply(target, args);
						};
					}
					return typeof value === "function" ? value.bind(target) : value;
				},
			}),
		);
	}
	return models;
}

const models = live
	? await gbotModels({
			refs: [agent.model, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, judgeModel],
		})
	: offlineModels();
const dir = await mkdtemp(join(tmpdir(), "gbot-replay-"));
const gbot = await startGbot(
	resolveConfig({ agent, storage: join(dir, "storage"), http: { listen: "127.0.0.1:0" }, router: { batchMs: 0 } }),
	{ models },
);

try {
	for (const question of ["When are you open on Sunday?", "Do you sell stamps?", "And on Saturday?"]) {
		const id = gbot.router.accept({ channel: "telegram", text: question });
		console.log(`owner: ${question}\nagent: ${((await gbot.router.wait(id)) as { text: string }).text}`);
	}
	const { rollouts } = await exportAgentRollouts(gbot.host.harness, gbot.host.root, { agent: agent.name });
	await gbot.close();

	const suite = replaySuite(rollouts, { agent, judgeModel, context: 1 });
	console.log(`replay cases: ${suite.cases.map((c) => `${c.id} ${JSON.stringify(c.input)}`).join("; ")}`);
	console.log(`tags of the first: ${suite.cases[0]?.tags?.join(", ")}`);

	const matrix = await runVariants(suite, teachers, { models, k: 2, concurrency: 2, outDir: join(dir, "runs") });
	const replayed: Rollout[] = [];
	for (const { name, run } of matrix.variants) {
		console.log(
			`${name}: ${run.summary.samples} samples, pass rate ${run.summary.passRate?.toFixed(2)}, mean reward ${run.summary.meanReward?.toFixed(2)}`,
		);
		const lines = (await readFile(join(run.dir as string, "rollouts.jsonl"), "utf8")).trim().split("\n");
		replayed.push(...lines.map((line) => JSON.parse(line) as Rollout));
	}

	// Claude's answers go in only because they are named here; GPT's are kept by default (check OpenAI's terms too).
	const { kept } = trainingRollouts(replayed, { includeModels: ["claude-*"] });
	const examples = sftExamples(kept, 0.8);
	const stats = trainingStats(examples);
	console.log(
		`SFT examples from ${replayed.length} replayed answers: ${stats.examples}, by model ${JSON.stringify(stats.models)}`,
	);
} finally {
	await gbot.close().catch(() => undefined);
	await rm(dir, { recursive: true, force: true });
}
