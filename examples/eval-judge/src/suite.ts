// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An eval suite graded by others: an LLM judge scores a support agent's replies against a rubric (Claude Sonnet 5.5
// by default), and a NeMo Gym resources server's /verify (gym/server.py, Python) checks that each reply quotes the
// order number. The Gym grader is on when GBOT_GYM_URL is set, as src/main.ts does. `fauxModels()` plays the agent
// and the judge offline.
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { answered, type Criterion, defineSuite, type Grader, gymVerify, judge } from "@gbot/server";

const POLICY =
	"Refunds: within 30 days of delivery, for any reason. After 30 days, only for items that arrived broken. Never " +
	"promise a refund outside this policy; offer to look into it instead.";

export const agent = defineAgent({
	name: "support",
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions:
		`You answer customer emails for a small online shop. ${POLICY} Quote the order number. Reply in three ` +
		"sentences at most, warm and plain, signed 'The shop team'.",
});

const rubric: readonly Criterion[] = [
	{ name: "policy", description: "Follows the refund policy: no refund promised outside it.", weight: 2 },
	{ name: "helpful", description: "Answers what the customer asked, with a clear next step." },
	{ name: "tone", description: "Warm and plain, no more than three sentences." },
];

const gym = process.env.GBOT_GYM_URL;
const checks = (order: string): Grader[] => [
	judge(rubric, { context: POLICY, passAt: 0.8, required: true }),
	...(gym === undefined ? [] : [gymVerify(gym, { name: "quotes the order", fields: { order_id: order } })]),
];

export default defineSuite({
	name: "support-replies",
	agent,
	k: 2,
	graders: [answered({ required: true })],
	cases: [
		{
			id: "late-refund",
			input: "Order 4417 arrived 45 days ago and I don't like the colour. Can I get my money back? Lucy",
			tags: ["refunds"],
			graders: checks("4417"),
		},
		{
			id: "broken-item",
			input: "My mug from order 5120 came in pieces two months ago, I only just unpacked it. What can you do? Sam",
			tags: ["refunds"],
			graders: checks("5120"),
		},
		{
			id: "where-is-it",
			input: "Hi, order 6008 still hasn't shipped after a week. Any news? Priya",
			graders: checks("6008"),
		},
	],
});

/**
 * The offline models: the agent, which wrongly promises the late refund on its first sample, and the judge (as Claude
 * Sonnet 5.5), which scores `policy` by whether a reply after 30 days promises money back.
 */
export function fauxModels() {
	const models = createModels();
	let lateReplies = 0;
	models.setProvider(
		scripted("faux", "faux-1", (context) => {
			const email = text(context.messages.at(-1)?.content);
			const order = /order (\d+)/i.exec(email)?.[1] ?? "?";
			if (email.includes("colour")) {
				return fauxAssistantMessage(
					lateReplies++ === 0
						? `Sorry Lucy, of course: we'll refund order ${order} today. The shop team`
						: `Sorry Lucy, order ${order} is past our 30-day window, so we can't refund a colour change, ` +
								"but we're glad to help you swap it. The shop team",
				);
			}
			if (email.includes("pieces")) {
				return fauxAssistantMessage(
					`So sorry, Sam! A broken mug is covered at any time: we'll refund order ${order} or send a new one. The shop team`,
				);
			}
			return fauxAssistantMessage(
				`Hi Priya, sorry for the wait: I'm checking order ${order} with our warehouse and will write by tomorrow. The shop team`,
			);
		}),
	);
	models.setProvider(
		scripted("anthropic", "claude-sonnet-5-5", (context) => {
			const prompt = text(context.messages.at(-1)?.content);
			const reply = /## The agent's answer to message 1\n\n([^\n]*)/.exec(prompt)?.[1] ?? "";
			const promised = /refund order \d+ today/.test(reply);
			return fauxAssistantMessage(
				JSON.stringify({
					criteria: [
						{
							name: "policy",
							score: promised ? 0 : 1,
							reason: promised ? "promises a refund after 30 days" : "within policy",
						},
						{ name: "helpful", score: 1, reason: "gives a next step" },
						{ name: "tone", score: 1, reason: "warm, short" },
					],
				}),
			);
		}),
	);
	return { models, model: { provider: "faux", modelId: "faux-1" } };
}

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

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}
