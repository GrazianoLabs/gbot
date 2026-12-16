// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Training data from live traffic. A shop's assistant runs on Claude and answers its owner four times: the owner rates
// one answer, corrects another, and says nothing about the rest. The export then shows each step of turning that
// traffic into SFT data for an open-weights model: Claude's turns are left out until you name them with
// `includeModels` (at your own judgment of Anthropic's terms), unrated turns can be kept for their clean signals, or
// scored by an LLM judge first, and the stats say what the data holds. `gbot export --sft --include-model 'claude-*'
// --unrated judge` does the same from the command line.
//
// Live with ANTHROPIC_API_KEY, on Claude Haiku 5.5 for the agent and the judge; otherwise scripted models.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	anthropicModels,
	DEFAULT_ONLINE_RUBRIC,
	exportAgentRollouts,
	judgeUnrated,
	resolveConfig,
	sftExamples,
	startGbot,
	trainingRollouts,
	trainingStats,
} from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const judgeModel = { provider: "anthropic", modelId: "claude-haiku-5-5" };

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

/** Offline, one scripted Haiku plays both the agent (unsure about stamps, wrong about the holiday) and the judge. */
function offlineModels() {
	const faux = fauxProvider({ provider: "anthropic", models: [{ id: "claude-haiku-5-5" }] });
	const step = (context: Context) => {
		const asked = text(context.messages.at(-1)?.content);
		const answer = /## The agent's answer\n\n(.*)/.exec(asked)?.[1];
		if (answer !== undefined) {
			const score = /not sure/.test(answer) ? 0.3 : 1;
			return fauxAssistantMessage(
				JSON.stringify({ criteria: [{ name: "rubric", score, reason: score === 1 ? "right" : "unhelpful" }] }),
			);
		}
		if (asked.startsWith("No,")) return fauxAssistantMessage("Sorry: on the holiday it opens 11:00 to 15:00.");
		if (asked.includes("Monday")) return fauxAssistantMessage("On Monday it opens at 08:00.");
		if (asked.includes("stamps")) return fauxAssistantMessage("I am not sure whether we sell stamps.");
		return fauxAssistantMessage("On Sundays it opens at 10:00 and closes at 16:00.");
	};
	const provider = new Proxy(faux.provider, {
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
	});
	const models = createModels();
	models.setProvider(provider);
	return models;
}

const models = live ? anthropicModels() : offlineModels();
const storage = await mkdtemp(join(tmpdir(), "gbot-live-training-"));
const gbot = await startGbot(
	resolveConfig({ agent, storage, http: { listen: "127.0.0.1:0" }, router: { batchMs: 0 } }),
	{ models },
);

try {
	const ask = async (question: string) => {
		const id = gbot.router.accept({ channel: "http", text: question });
		console.log(`owner: ${question}\nagent: ${((await gbot.router.wait(id)) as { text: string }).text}`);
		return id;
	};
	const sunday = await ask("When are you open on Sunday?");
	await gbot.feedback?.record({ message: sunday }, { score: 1, source: "api" });
	await ask("Do you sell stamps?");
	await ask("Are you open on Easter Monday?");
	// A correction is an implicit thumbs down on the answer before it.
	await ask("No, Easter Monday is a public holiday.");

	const { rollouts } = await exportAgentRollouts(gbot.host.harness, gbot.host.root, { agent: agent.name });
	console.log(`live turns: ${rollouts.length}, rewards ${rollouts.map((r) => r.reward ?? "none").join(", ")}`);

	// 1. By default a training export leaves out every turn a Claude model wrote.
	const strict = trainingRollouts(rollouts);
	console.log(`default: ${strict.kept.length} kept, ${strict.leftOut} written by Claude left out`);

	// 2. Naming the models (or a pattern) keeps their turns: your call on the provider's terms.
	const { kept } = trainingRollouts(rollouts, { includeModels: ["claude-*"] });
	const turns = (list: ReturnType<typeof sftExamples>) =>
		list.map((e) => `${e.metadata.turn_index} (${e.metadata.reward_source})`).join(", ");
	console.log(`with claude-*: ${kept.length} kept`);
	console.log(`rated >= 0.8 only: ${turns(sftExamples(kept, 0.8))}`);

	// 3. Unrated turns that ended with an answer and no errors; the corrected turn is rated 0, so it stays out.
	console.log(`plus unrated clean turns: ${turns(sftExamples(kept, { unrated: "clean" }))}`);

	// 4. Or let a judge score the unrated turns first, which also catches an unhelpful answer with clean signals.
	const judged = await judgeUnrated(kept, DEFAULT_ONLINE_RUBRIC, models, { model: judgeModel });
	console.log(`judge scored ${judged.judged} unrated turns: ${judged.rollouts.map((r) => r.reward).join(", ")}`);
	const examples = sftExamples(judged.rollouts, 0.8);
	console.log(`after judging, reward >= 0.8: ${turns(examples)}`);

	const stats = trainingStats(examples);
	console.log(
		`stats: ${stats.examples} examples, models ${JSON.stringify(stats.models)}, ` +
			`sources ${JSON.stringify(stats.sources)}, max ${stats.tokens.max} tokens`,
	);
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
