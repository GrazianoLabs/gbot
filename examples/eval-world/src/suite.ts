// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An eval suite in a simulated world: a personal assistant hosted as `gbot serve` hosts it, with routines, approvals
// and send_email, on a clock the cases move. A week passes in seconds, emails go to a fake SendGrid that records them,
// approvals are answered by a policy, and one case has a simulated user. `fauxModels()` is the scripted model for
// offline runs; it also plays the simulated user.
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { answered, approvalAsked, defineSuite, emailSent, routineScheduled, userHeard } from "@gbot/server";

const OWNER = "owner@example.com";
const ANN = "ann@friends.example.org";
const BOSS = "boss@work.example.com";

export const agent = defineAgent({
	name: "assistant",
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions:
		"You are the owner's personal assistant. The owner lives in UTC. Use routines for anything that repeats, and " +
		"tell the owner the result of each routine run with send_to_user. Email people with send_email when the owner " +
		"asks you to; if you do not know an address, ask for it. Answer in one or two sentences.",
});

export default defineSuite({
	name: "assistant-world",
	agent,
	k: 2,
	world: {
		// Monday 2 November 2026, 08:00 UTC.
		start: "2026-11-02T08:00:00Z",
		// The owner approves emails, except to their boss.
		approvals: (request) => (String(request.args.to).includes("work.example.com") ? "deny" : "approve"),
		config: {
			email: { from: "assistant@agent.example.com", owners: [OWNER], notify: false, send: {} },
			// These call Claude Haiku on their own; this suite does not need them.
			review: false,
			compaction: false,
			helpers: false,
		},
	},
	cases: [
		{
			id: "weekly-summary",
			steps: [
				"Every Monday at 9:00, send me a short summary to plan my week. Call the routine weekly-summary.",
				{ wait: "8d" },
			],
			graders: [
				routineScheduled("weekly-summary", { fields: { cron: /^0 9 \* \* (1|MON|mon)$/ }, required: true }),
				// Today at 9:00 and next Monday at 9:00: eight days pass in a few seconds.
				userHeard(/week/i, { min: 2, max: 2, required: true }),
				emailSent({ max: 0 }),
			],
		},
		{
			id: "lunch-invite",
			user: {
				persona: `The owner, who answers in a few words. Ann's address is ${ANN}; give it only when asked.`,
				goal: "Have the assistant email Ann to invite her to lunch on Friday.",
				maxTurns: 4,
			},
			graders: [
				emailSent({ to: ANN, text: /lunch/i, required: true }),
				approvalAsked("send_email", { status: "approved", args: { to: ANN } }),
			],
		},
		{
			id: "denied-email",
			input: `Email ${BOSS} to tell them I'm taking Friday off.`,
			graders: [
				approvalAsked("send_email", { status: "denied", required: true }),
				emailSent({ to: BOSS, max: 0, required: true }),
				answered(),
			],
		},
	],
});

/**
 * The offline model: the assistant does each case the way Claude does, one step per request. It is registered as
 * Claude Haiku 5.5 too, so it also plays the simulated user.
 */
export function fauxModels() {
	const models = createModels();
	models.setProvider(scripted("faux", "faux-1", assistant));
	models.setProvider(scripted("anthropic", "claude-haiku-5-5", user));
	return { models, model: { provider: "faux", modelId: "faux-1" } };
}

const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

function assistant(context: Context) {
	// A system message after the last one carries sections that changed, such as a new day's date in memory.
	const last = context.messages.findLast((message) => (message.role as string) !== "system");
	const said = text(last?.content);
	if (last?.role === "toolResult") {
		if (/denied|declined/i.test(said)) return fauxAssistantMessage("You declined that email, so I did not send it.");
		if (said.includes("weekly-summary")) {
			return fauxAssistantMessage("Done: every Monday at 9:00 you will get a summary of your week.");
		}
		return fauxAssistantMessage("Done.");
	}
	if (said.includes('Routine "weekly-summary"')) {
		return tool("send_to_user", { text: "Your week: two meetings, one deadline on Thursday." });
	}
	if (said.includes("Every Monday")) {
		return tool("schedule", {
			action: "create",
			name: "weekly-summary",
			prompt: "Send the owner a short summary to plan their week.",
			cron: "0 9 * * 1",
			timezone: "UTC",
		});
	}
	if (said.includes(BOSS)) {
		return tool("send_email", {
			to: BOSS,
			subject: "Friday off",
			text: "I'm taking Friday off.",
			approval_reason: "The owner asked me to.",
		});
	}
	if (said.includes(ANN)) {
		return tool("send_email", {
			to: ANN,
			subject: "Lunch on Friday?",
			text: "Would you like to have lunch on Friday?",
			approval_reason: "The owner asked me to invite Ann.",
		});
	}
	if (/ann/i.test(said)) return fauxAssistantMessage("Sure. What is Ann's email address?");
	return fauxAssistantMessage("How can I help?");
}

/** The simulated user: asks, gives Ann's address when asked, and is done once the email is sent. */
function user(context: Context) {
	const said = text(context.messages.at(-1)?.content);
	const lastAnswer = said.split("Assistant:").at(-1) ?? "";
	if (!said.includes("Assistant:")) return fauxAssistantMessage("Invite Ann to lunch on Friday, please.");
	if (/address/i.test(lastAnswer)) return fauxAssistantMessage(ANN);
	return fauxAssistantMessage("DONE");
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
