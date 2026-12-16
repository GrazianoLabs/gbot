// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// What both suites share: graders for the format the live agents promise, and the scripted model that plays an agent
// offline, one step per request.
import type { Context } from "@earendil-works/pi-ai";
import { type fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { type Grader, type GraderOptions, grader } from "@gbot/server";

/** The model both agents run on in the live config, as `gbot serve` on nucbox runs them. */
export const LIVE_MODEL = { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" };

/** The owner both agents answer, and the world's server settings for them (as in the live config, minus Telegram). */
export const OWNER = "owner@example.com";
export function worldConfig(from: string) {
	return {
		email: { from, owners: [OWNER], notify: false },
		// These call Claude Haiku on their own; these suites do not need them.
		review: false,
		compaction: false,
		helpers: false,
	} as const;
}

const pass = (ok: boolean, reason: string) => ({ score: ok ? 1 : 0, reason });

/** No Markdown in the answer: no bold, headings, links or code fences. Dashes and numbered lines are plain text. */
export function plainText(options: GraderOptions = {}): Grader {
	const markdown = /\*\*|__|^#{1,6} |\]\(|```/m;
	return grader(
		options.name ?? "plain text",
		(run) => {
			const found = run.answer.match(markdown);
			return pass(found === null, found === null ? "no Markdown" : `Markdown: ${JSON.stringify(found[0])}`);
		},
		options,
	);
}

/** An email reply body: no subject line, and signed by nothing. */
export function replyBody(options: GraderOptions = {}): Grader {
	const signOff = /^(best|regards|kind regards|cheers|thanks|thank you|sincerely|warmly|yours)\b.{0,20}$|^--\s*$/im;
	return grader(
		options.name ?? "reply body",
		(run) => {
			if (/^\s*subject:/im.test(run.answer)) return pass(false, "has a subject line");
			const found = run.answer.match(signOff);
			return pass(
				found === null,
				found === null ? "no subject, no sign-off" : `signed: ${JSON.stringify(found[0])}`,
			);
		},
		options,
	);
}

/** At most `max` characters: short enough to read on a phone. */
export function shortAnswer(max: number, options: GraderOptions = {}): Grader {
	return grader(
		options.name ?? `at most ${max} characters`,
		(run) => pass(run.answer.length <= max, `${run.answer.length} characters`),
		options,
	);
}

/** The answer says how sure the agent is. */
export function saysHowSure(options: GraderOptions = {}): Grader {
	const sureness =
		/\b(sure|certain|certainly|confident|confidence|definitely|likely|unlikely|probably|unsure|uncertain|well[- ]established|i (think|believe))\b/i;
	return grader(
		options.name ?? "says how sure",
		(run) => pass(sureness.test(run.answer), sureness.test(run.answer) ? "states its confidence" : "no confidence"),
		options,
	);
}

/** The agent called at least one of these tools. */
export function calledOneOf(tools: readonly string[], options: GraderOptions = {}): Grader {
	return grader(
		options.name ?? `called one of ${tools.join(", ")}`,
		(run) => {
			const called = run.toolCalls.filter((call) => tools.includes(call.name)).map((call) => call.name);
			return pass(called.length > 0, `called: ${run.toolCalls.map((call) => call.name).join(", ") || "none"}`);
		},
		options,
	);
}

export function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

/** The latest message from the owner (or a routine run), as text. */
export function lastUserText(context: Context): string {
	const last = [...context.messages].reverse().find((message) => message.role === "user");
	return text(last?.content);
}

/** A faux provider that answers every request with `step`, so a case can take any number of requests. */
export function scripted(
	provider: string,
	id: string,
	step: (context: Context) => ReturnType<typeof fauxAssistantMessage>,
) {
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
