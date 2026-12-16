// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Two small suites for the sweep: shop hours, and arithmetic. Both run on whatever model a variant names.
import { defineAgent } from "@gbot/sdk";
import { answerIncludes, defineSuite } from "@gbot/server";

const model = { provider: "local", modelId: "qwen3.5-9b" };

export const hours = defineSuite({
	name: "hours",
	agent: defineAgent({
		name: "shop",
		model,
		instructions: "The shop opens 10:00 to 16:00 on Sundays and 08:00 to 20:00 on weekdays. Answer in one sentence.",
	}),
	cases: [
		{ id: "sunday", input: "When do you open on Sunday?", graders: [answerIncludes("10:00")] },
		{ id: "monday", input: "When do you close on Monday?", graders: [answerIncludes("20:00")] },
	],
});

export const sums = defineSuite({
	name: "sums",
	agent: defineAgent({ name: "calc", model, instructions: "Answer with the number only." }),
	cases: [
		{ id: "add", input: "What is 17 + 25?", graders: [answerIncludes("42")] },
		{ id: "times", input: "What is 6 * 7?", graders: [answerIncludes("42")] },
	],
});

export default hours;
