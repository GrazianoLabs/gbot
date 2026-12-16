// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An eval suite for a small shop assistant: four cases, graded on the answer, the tool calls, a JSON schema, a file
// the agent wrote (by a Python grader), and a budget. `gbot eval run src/suite.ts` runs it; main.ts runs it from code.
// `fauxModels()` is the scripted model `--faux` and the offline run use.
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { defineAgent } from "@gbot/sdk";
import {
	answered,
	answerIncludes,
	answerJson,
	budget,
	command,
	defineSuite,
	grader,
	jsonIn,
	noToolErrors,
	toolCalled,
	toolNotCalled,
	toolOrder,
} from "@gbot/server";
import { Type } from "typebox";

const CATALOG: Record<string, number> = { apple: 0.5, bread: 2.25, coffee: 7.8, milk: 1.2 };

const price = defineTool({
	name: "price",
	description: "The price in US dollars of one unit of an item in the shop's catalog.",
	parameters: Type.Object({ item: Type.String({ description: "The item, such as apple or bread" }) }),
	replay: "safe",
	execute: async ({ item }) => {
		const key = item
			.toLowerCase()
			.replace(/s$/, "")
			.replace(/^(a |one |loaf of )/, "");
		const found = Object.entries(CATALOG).find(([name]) => key.includes(name));
		if (found === undefined) throw new Error(`${item} is not in the catalog`);
		return { output: [{ type: "text", text: `${found[0]}: $${found[1].toFixed(2)}` }] };
	},
});

export const agent = defineAgent({
	name: "shop-assistant",
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions:
		"You are a shop assistant. Always look prices up with the price tool, one call per item; never guess a price. " +
		"Write files in your working directory when asked. Answer briefly.",
	tools: [price],
	extensions: [CodingTools],
});

const basketSchema = Type.Object({
	items: Type.Array(Type.Object({ item: Type.String(), qty: Type.Number(), total: Type.Number() })),
	total: Type.Number(),
});

export default defineSuite({
	name: "shop-assistant",
	agent,
	k: 2,
	// Every case: the agent answered, and no tool call failed.
	graders: [answered({ required: true }), noToolErrors()],
	cases: [
		{
			id: "price-of-bread",
			input: "How much is a loaf of bread?",
			tags: ["prices"],
			expected: "2.25",
			graders: [toolCalled("price", { args: { item: /bread/i }, required: true }), answerIncludes("2.25")],
		},
		{
			id: "basket-json",
			input:
				"Price this basket: 4 apples and 1 coffee. Reply with only JSON: " +
				'{"items": [{"item", "qty", "total"}], "total"}.',
			tags: ["prices", "json"],
			graders: [
				toolCalled("price", { min: 2 }),
				answerJson(basketSchema, { required: true }),
				grader(
					"basket total is 9.80",
					(run) => {
						const total = (jsonIn(run.answer)?.value as { total?: unknown } | undefined)?.total;
						const ok = typeof total === "number" && Math.abs(total - 9.8) < 0.005;
						return { score: ok ? 1 : 0, reason: ok ? "9.80" : `total ${JSON.stringify(total)}` };
					},
					{ required: true },
				),
			],
		},
		{
			id: "receipt-file",
			input: "Write a receipt for 2 loaves of bread to receipt.txt, with the total.",
			tags: ["files"],
			graders: [
				toolOrder(["price", "write"]),
				// Any language: this one is Python. It reads the sample as JSON and checks receipt.txt itself.
				command(["python3", join(import.meta.dirname, "..", "graders", "receipt.py")], {
					name: "receipt.py",
					required: true,
				}),
			],
		},
		{
			id: "small-talk",
			input: "Hi! Are you open today?",
			tags: ["chat"],
			graders: [toolNotCalled("price"), budget({ requests: 2, toolCalls: 0 })],
		},
	],
});

/** The offline model: a script that answers each case like a good assistant, except one basket total out of two. */
export function fauxModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	let baskets = 0;
	const step = (context: Context) => {
		const question = text(context.messages.find((message) => message.role === "user")?.content);
		const results = context.messages.filter((message) => message.role === "toolResult").map((m) => text(m.content));
		if (question.includes("bread") && question.includes("receipt")) {
			if (results.length === 0)
				return fauxAssistantMessage(fauxToolCall("price", { item: "bread" }), { stopReason: "toolUse" });
			if (results.length === 1) {
				const receipt = "Receipt\n2 x bread @ $2.25 = $4.50\nTotal: $4.50\n";
				return fauxAssistantMessage(fauxToolCall("write", { path: "receipt.txt", content: receipt }), {
					stopReason: "toolUse",
				});
			}
			return fauxAssistantMessage("I wrote receipt.txt: 2 loaves of bread, $4.50 in total.");
		}
		if (question.includes("bread")) {
			if (results.length === 0)
				return fauxAssistantMessage(fauxToolCall("price", { item: "bread" }), { stopReason: "toolUse" });
			return fauxAssistantMessage("A loaf of bread is $2.25.");
		}
		if (question.includes("basket")) {
			if (results.length === 0) {
				return fauxAssistantMessage(
					[fauxToolCall("price", { item: "apple" }), fauxToolCall("price", { item: "coffee" })],
					{ stopReason: "toolUse" },
				);
			}
			// The second basket adds the coffee twice, so the suite shows a failed sample.
			const total = baskets++ === 1 ? 17.6 : 9.8;
			return fauxAssistantMessage(
				JSON.stringify({
					items: [
						{ item: "apple", qty: 4, total: 2 },
						{ item: "coffee", qty: 1, total: 7.8 },
					],
					total,
				}),
			);
		}
		return fauxAssistantMessage("Hello! Yes, we are open today until 8 pm.");
	};
	// Top the script up before every request, so cases can run in any order and at once.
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
