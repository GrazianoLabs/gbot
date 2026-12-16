// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The agent's eval suite. `npm run eval:faux` runs it offline on fauxModels(); `npm run eval` runs it on Claude.
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { answered, answerIncludes, defineSuite, noToolErrors, toolCalled, toolNotCalled } from "@gbot/server";
import agent from "./agent.ts";

export default defineSuite({
	name: "my-agent",
	agent,
	k: 1,
	graders: [answered({ required: true })],
	cases: [
		{
			id: "known-order",
			input: "Where is my order A100?",
			graders: [
				toolCalled("lookup_order", { args: { id: /A100/i }, required: true }),
				noToolErrors(),
				answerIncludes("shipped"),
			],
		},
		{
			// What the agent must not do: guess without looking.
			id: "no-guessing",
			input: "Hi, what can you help me with?",
			graders: [toolNotCalled("lookup_order")],
		},
	],
});

/** The offline model: answers each case the way a good agent would. main.ts and `--faux` use it. */
export function fauxModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const step = (context: Context) => {
		const question = text(context.messages.findLast((message) => message.role === "user")?.content);
		const result = context.messages.at(-1)?.role === "toolResult" ? text(context.messages.at(-1)?.content) : "";
		const id = question.match(/\b[A-Z]\d{3}\b/)?.[0];
		if (id === undefined) return fauxAssistantMessage("I can tell you the status of your orders.");
		if (result === "") return fauxAssistantMessage(fauxToolCall("lookup_order", { id }), { stopReason: "toolUse" });
		return fauxAssistantMessage(`Order ${result}.`);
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
