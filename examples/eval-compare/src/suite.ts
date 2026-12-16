// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A suite with variants and a committed baseline: a travel assistant, graded on facts and on a JSON plan. The
// `terse` variant changes the instructions, which breaks the JSON case; `gbot eval run --baseline baseline.json`
// fails on such a drop, and `--variants default,terse,claude-sonnet-5-5` runs them side by side. `fauxModels()` is
// the scripted model for offline runs, and it follows the instructions as Claude would.
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { answerIncludes, answerJson, defineSuite } from "@gbot/server";

const TERSE = "Answer in five words or fewer, never in JSON.";

export const agent = defineAgent({
	name: "travel",
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions: "You are a travel assistant. Be accurate. When asked for JSON, answer with the JSON only.",
});

export default defineSuite({
	name: "travel",
	agent,
	k: 2,
	variants: {
		default: {},
		terse: { instructions: `You are a travel assistant. ${TERSE}` },
	},
	cases: [
		{ id: "capital", input: "What is the capital of Japan?", graders: [answerIncludes("Tokyo")] },
		{
			id: "distance",
			input: "Roughly how many miles is 10 km? Give one decimal.",
			graders: [answerIncludes("6.2")],
		},
		{
			id: "weekend-plan",
			input:
				'Plan a weekend in Kyoto as JSON: {"days": [{"day": "Saturday", "places": ["..."]}, ...]}, two days, ' +
				"two places each.",
			graders: [
				answerJson({
					type: "object",
					required: ["days"],
					properties: {
						days: {
							type: "array",
							minItems: 2,
							maxItems: 2,
							items: { type: "object", required: ["day", "places"] },
						},
					},
				}),
			],
		},
	],
});

/** The offline model: answers each case, and follows the terse instructions when a variant gives them. */
export function fauxModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const step = (context: Context) => {
		const terse = JSON.stringify(context).includes(TERSE);
		const asked = text(context.messages.at(-1)?.content);
		if (asked.includes("Japan")) return fauxAssistantMessage("Tokyo.");
		if (asked.includes("miles"))
			return fauxAssistantMessage(terse ? "About 6.2 miles." : "10 km is about 6.2 miles.");
		if (terse) return fauxAssistantMessage("Temples Saturday, gardens Sunday.");
		return fauxAssistantMessage(
			JSON.stringify({
				days: [
					{ day: "Saturday", places: ["Kinkaku-ji", "Gion"] },
					{ day: "Sunday", places: ["Fushimi Inari", "Arashiyama"] },
				],
			}),
		);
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
	return { models, model: { provider: "faux", modelId: "faux-1" } };
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}
