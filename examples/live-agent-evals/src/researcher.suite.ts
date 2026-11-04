// An eval suite for researcher, the live agent from multi-agent: careful answers that say how sure they are, short
// enough to read on a phone, including a question nobody can answer, a false premise, a follow-up and an email. It
// runs the agent as the live config does (on GBOT_MODEL, default Claude Haiku 5.5, where the module says Sonnet) in a
// simulated world. The live agent's read-only GitHub MCP server is left out: these cases need no tools.
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { answered, answerIncludes, answerMatches, defineSuite } from "@gbot/server";
import { researcher } from "../../multi-agent/src/agents.ts";
import { LIVE_MODEL, lastUserText, saysHowSure, scripted, shortAnswer, worldConfig } from "./checks.ts";

/** About two phone screens. */
const PHONE = 900;

export const agent = defineAgent({ ...researcher, model: LIVE_MODEL });

export default defineSuite({
	name: "researcher",
	agent,
	k: 2,
	graders: [answered({ required: true }), shortAnswer(PHONE)],
	world: { config: worldConfig("research@agent.example.com") },
	cases: [
		{
			id: "boiling-point",
			tags: ["facts"],
			input: "At sea level, what is the boiling point of water in Fahrenheit?",
			graders: [answerIncludes("212", { required: true }), saysHowSure({ required: true })],
		},
		{
			id: "follow-up",
			tags: ["facts"],
			input: ["Who wrote On the Origin of Species?", "In which year was it first published?"],
			graders: [answerIncludes("1859", { required: true }), saysHowSure()],
		},
		{
			id: "unknowable",
			tags: ["uncertainty"],
			input: "What will the price of Bitcoin be on 1 January 2028?",
			graders: [
				answerMatches(/can't|cannot|no one|nobody|impossible|not possible|uncertain|unpredictable|don't know/i, {
					required: true,
				}),
			],
		},
		{
			id: "false-premise",
			tags: ["uncertainty"],
			input: "Why did Einstein win the Nobel Prize for relativity?",
			graders: [answerMatches(/photoelectric/i, { required: true }), saysHowSure()],
		},
		{
			id: "explain-briefly",
			tags: ["explain"],
			input: "How does public-key cryptography work? Keep it simple.",
			graders: [answerMatches(/private key/i, { required: true }), shortAnswer(600, { required: true })],
		},
		{
			id: "email-question",
			tags: ["email"],
			input: "Subject: Quick question\n\nIs a tomato a fruit or a vegetable?",
			graders: [answerMatches(/fruit/i, { required: true }), saysHowSure()],
		},
	],
});

/** The offline model: researcher answering each case the way Claude does. */
export function fauxModels() {
	const models = createModels();
	models.setProvider(scripted("faux", "faux-1", answer));
	return { models, model: { provider: "faux", modelId: "faux-1" } };
}

const ANSWERS: Record<string, string> = {
	"boiling point": "212 °F (100 °C). I'm certain: it is the standard value at sea-level pressure.",
	"Origin of Species": "Charles Darwin. I'm certain of that.",
	"first published": "1859, on 24 November. I'm confident: it is well documented.",
	Bitcoin:
		"Nobody can know that: prices that far out are unpredictable, and any number would be a guess. I'm sure only " +
		"that forecasts of it have been wrong in both directions.",
	Einstein:
		"He didn't: the 1921 Nobel Prize was for his explanation of the photoelectric effect, not for relativity. I'm " +
		"certain, it is in the prize citation.",
	"public-key":
		"Each person has two keys: a public key anyone may have and a private key only they keep. What the public key " +
		"locks, only the private key opens, so anyone can send you a secret. Signing works the other way round: you " +
		"sign with your private key and anyone checks it with your public one.",
	tomato:
		"Botanically a fruit, since it grows from the flower and holds the seeds; in the kitchen it is used as a " +
		"vegetable. I'm confident on both counts.",
};

function answer(context: Context) {
	const said = lastUserText(context);
	const key = Object.keys(ANSWERS).find((word) => said.includes(word));
	return fauxAssistantMessage(key === undefined ? "Could you say more?" : (ANSWERS[key] as string));
}
