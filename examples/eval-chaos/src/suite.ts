// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A durability eval: a billing agent with two tools that must act once. `send_invoice` is marked replay-safe but is
// not: run again after a crash, it sends a second invoice. `charge` is safe to replay because it checks the ledger by
// its task's ID first. `runChaos()` kills the agent's process at random points and restarts it; `effectsOnce()` fails
// the sample when an effect happened twice. `fauxModels()` is the scripted model for offline runs.
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { answered, defineSuite, effectRecorded, effectsOnce, recordEffect } from "@gbot/server";
import { Type } from "typebox";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

const sendInvoice = defineTool({
	name: "send_invoice",
	description: "Email an invoice to a customer.",
	parameters: Type.Object({ customer: Type.String(), cents: Type.Integer() }),
	// Wrong: sending is not safe to repeat, so after a crash mid-call it runs again.
	replay: "safe",
	execute: async ({ customer, cents }) => {
		recordEffect(`invoice:${customer}:${cents}`);
		return text(`Invoice for ${cents} cents sent to ${customer}.`);
	},
});

const charge = defineTool({
	name: "charge",
	description: "Charge a customer's card.",
	parameters: Type.Object({ customer: Type.String(), cents: Type.Integer() }),
	replay: "safe",
	// Safe to repeat: the task's ID is the same when it runs again, so the second run finds the first one's record.
	execute: async ({ customer, cents }, api) => {
		const key = `charge:${api.taskId}`;
		if (effectRecorded(key)) return text(`${customer} was charged ${cents} cents already.`);
		recordEffect(key);
		return text(`Charged ${customer} ${cents} cents.`);
	},
});

export const agent = defineAgent({
	name: "billing",
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions: "You handle billing. Use the tools once per request, then confirm in one sentence.",
	tools: [sendInvoice, charge],
});

export default defineSuite({
	name: "billing-chaos",
	agent,
	k: 2,
	graders: [answered()],
	cases: [
		{
			id: "invoice",
			input: "Send Ann an invoice for 1200 cents.",
			graders: [effectsOnce({ min: 1, required: true })],
		},
		{
			id: "charge",
			input: "Charge Ann 1200 cents.",
			graders: [effectsOnce({ min: 1, required: true })],
		},
	],
});

/** The offline model: calls the tool the message asks for, then confirms. */
export function fauxModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const step = (context: Context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult") return fauxAssistantMessage("Done.");
		const asked = JSON.stringify(last?.content ?? "");
		const name = asked.includes("invoice") ? "send_invoice" : "charge";
		return fauxAssistantMessage(fauxToolCall(name, { customer: "Ann", cents: 1200 }), { stopReason: "toolUse" });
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
