// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Feedback and online evaluation, offline. The owner asks a shop's assistant three things: they rate the first answer
// with a thumbs up over HTTP, and correct the second ("No, ..."), which counts as an implicit thumbs down. The online
// judge then reads the day's turns, and the export turns it all into rewards: the owner's signals first, the judge's
// score where the owner said nothing. The well-rated turns become SFT examples, and the corrected turn becomes an eval
// case. Live with ANTHROPIC_API_KEY, on Claude Haiku 5.5 for the agent and the judge; otherwise scripted models.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	anthropicModels,
	captureCase,
	dayOf,
	exportAgentRollouts,
	findTurn,
	resolveConfig,
	sftExamples,
	startGbot,
} from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

/** A faux model that answers each request with `step`. */
function scripted(provider: string, id: string, step: (context: Context) => ReturnType<typeof fauxAssistantMessage>) {
	const faux = fauxProvider({ provider, models: [{ id }] });
	return new Proxy(faux.provider, {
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
}

/** The agent gets the holiday wrong until corrected; the judge (as Haiku 5.5) checks the hours it gives. */
function offlineModels() {
	const models = createModels();
	models.setProvider(
		scripted("faux", "faux-1", (context) => {
			const asked = text(context.messages.at(-1)?.content);
			if (asked.startsWith("No,")) return fauxAssistantMessage("Sorry: on the holiday it opens 11:00 to 15:00.");
			if (asked.includes("Monday")) return fauxAssistantMessage("On Monday it opens at 08:00.");
			return fauxAssistantMessage("On Sundays it opens at 10:00 and closes at 16:00.");
		}),
	);
	models.setProvider(
		scripted("anthropic", "claude-haiku-5-5", (context) => {
			const answer = /## The agent's answer\n\n(.*)/.exec(text(context.messages.at(-1)?.content))?.[1] ?? "";
			const score = /11:00|10:00/.test(answer) ? 1 : 0.3;
			const reason = score === 1 ? "the right hours" : "not the holiday hours";
			return fauxAssistantMessage(JSON.stringify({ criteria: [{ name: "rubric", score, reason }] }));
		}),
	);
	return models;
}

const storage = await mkdtemp(join(tmpdir(), "gbot-feedback-"));
const gbot = await startGbot(
	resolveConfig({
		agent,
		model: live ? { provider: "anthropic", modelId: "claude-haiku-5-5" } : { provider: "faux", modelId: "faux-1" },
		storage,
		http: { listen: "127.0.0.1:0" },
		router: { batchMs: 0 },
		// Every turn is judged here, to show it; a real server judges a sample (default 10%) each night.
		feedback: { judge: { sample: 1 } },
	}),
	{ models: live ? anthropicModels() : offlineModels() },
);

try {
	const ask = async (question: string) => {
		const id = gbot.router.accept({ channel: "http", text: question });
		console.log(`owner: ${question}\nagent: ${((await gbot.router.wait(id)) as { text: string }).text}`);
		return id;
	};
	const sunday = await ask("When are you open on Sunday?");
	// The owner rates the answer, as the Telegram buttons, an email reply of +1 or `gbot chat` /good would.
	const rated = await fetch(`${gbot.api.url}/v1/feedback`, {
		method: "POST",
		headers: { authorization: `Bearer ${gbot.api.token}`, "content-type": "application/json" },
		body: JSON.stringify({ message: sunday, score: "good", note: "clear" }),
	});
	console.log(`rated turn 0 with a thumbs up: ${rated.status}`);
	await ask("Are you open on Easter Monday?");
	// A correction is an implicit thumbs down on the answer before it.
	await ask("No, Easter Monday is a public holiday.");

	const judged = await gbot.feedback?.judgeDay(dayOf(Date.now()));
	console.log(`the judge read ${judged?.judged} turns`);

	const { rollouts } = await exportAgentRollouts(gbot.host.harness, gbot.host.root, { agent: agent.name });
	for (const rollout of rollouts) {
		console.log(
			`turn ${rollout.gbot.turn_index}: reward ${rollout.reward} (${rollout.gbot.reward?.source ?? "none"})`,
		);
	}
	const examples = sftExamples(rollouts, 0.8);
	console.log(
		`SFT examples with reward >= 0.8: ${examples.length}, turns ${examples.map((e) => e.metadata.turn_index).join(", ")}`,
	);
	console.log(`first example roles: ${examples[0]?.messages.map((message) => message.role).join(", ")}`);

	// The corrected turn as an eval case, as `gbot eval capture 1` writes it.
	const worst = [...rollouts].sort((a, b) => (a.reward ?? 1) - (b.reward ?? 1))[0];
	const turn = findTurn(rollouts, String(worst?.gbot.turn_index));
	if (turn !== undefined) {
		const suite = captureCase(turn, { agent: agent.name, configImport: "../gbot.config.ts" });
		console.log(`captured turn ${turn.gbot.turn_index} as a case:`);
		console.log(suite.slice(suite.indexOf("\tcases: [")).trimEnd());
	}
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
