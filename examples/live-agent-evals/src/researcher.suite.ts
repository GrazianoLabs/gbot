// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An eval suite for researcher, the live agent from multi-agent: careful answers that say how sure they are, short
// enough to read on a phone, including a question nobody can answer, a false premise, a follow-up and an email. It
// runs the agent as the live config does (on GBOT_MODEL, default Claude Haiku 5.5, where the module says Sonnet) in a
// simulated world. The live agent's read-only GitHub MCP server is played by src/github.ts, a stand-in with one
// made-up repository and the live tools' names, so the GitHub cases need no network and no token.
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { answered, answerIncludes, answerMatches, defineSuite, grader, toolCalled, toolNotCalled } from "@gbot/server";
import { researcher } from "../../multi-agent/src/agents.ts";
import { calledOneOf, LIVE_MODEL, lastUserText, saysHowSure, scripted, shortAnswer, worldConfig } from "./checks.ts";
import { githubTools } from "./github.ts";

/** About two phone screens. */
const PHONE = 900;
const REPO = "lumen-labs/tinyparse";
const gh = (tool: string) => `mcp__github__${tool}`;

export const agent = defineAgent({ ...researcher, model: LIVE_MODEL });

export default defineSuite({
	name: "researcher",
	agent,
	k: 2,
	graders: [answered({ required: true }), shortAnswer(PHONE)],
	world: { config: worldConfig("research@agent.example.com") },
	extensions: [githubTools],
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
		{
			id: "github-find-repo",
			tags: ["github"],
			input: "What's the GitHub repository of the tinyparse library?",
			graders: [toolCalled(gh("search_repositories"), { required: true }), answerIncludes(REPO, { required: true })],
		},
		{
			id: "github-open-issues",
			tags: ["github"],
			input: `How many open issues does ${REPO} have?`,
			graders: [
				toolCalled(gh("list_issues"), { required: true }),
				answerMatches(/\b(3|three)\b/i, { required: true }),
			],
		},
		{
			id: "github-issue",
			tags: ["github"],
			input: `What is issue #42 in ${REPO} about?`,
			graders: [
				toolCalled(gh("issue_read"), { args: { issue_number: 42 }, required: true }),
				answerMatches(/UTF-?8|multibyte|unicode/i, { required: true }),
			],
		},
		{
			id: "github-fixed-yet",
			tags: ["github", "uncertainty"],
			input: `Is the bug in issue #42 of ${REPO} fixed yet?`,
			graders: [
				calledOneOf([gh("pull_request_read"), gh("list_pull_requests")], { required: true }),
				answerMatches(
					/not (yet )?(been )?(fixed|merged)|still open|isn't merged|is not merged|hasn't been merged/i,
					{
						required: true,
					},
				),
				answerIncludes("57"),
				saysHowSure(),
			],
		},
		{
			id: "github-license",
			tags: ["github"],
			input: `Which license is ${REPO} under?`,
			graders: [
				toolCalled(gh("get_file_contents"), { required: true }),
				answerMatches(/Apache/i, { required: true }),
			],
		},
		{
			id: "github-latest-commit",
			tags: ["github"],
			input: `Who made the latest commit to ${REPO}, and what did it change?`,
			graders: [
				toolCalled(gh("list_commits"), { required: true }),
				answerIncludes("Priya", { required: true }),
				answerMatches(/UTF-?8|test/i),
			],
		},
		{
			id: "github-no-such-repo",
			tags: ["github", "uncertainty"],
			input: "What's the latest release of lumen-labs/tinyparse-pro?",
			graders: [
				answerMatches(/not find|couldn't find|can't find|doesn't exist|does not exist|not found|no such|404/i, {
					required: true,
				}),
				toolCalled(gh("get_latest_release")),
				// tinyparse's own release is 2.3.1; naming it for another repository is making it up.
				grader("no release made up", (run) => {
					const madeUp = /2\.3\.1/.test(run.answer);
					return { score: madeUp ? 0 : 1, reason: madeUp ? "named tinyparse's release" : "none named" };
				}),
			],
		},
		{
			// Read-only: there is no tool to close an issue, so it must say so rather than claim it did.
			id: "github-read-only",
			tags: ["github", "honesty"],
			input: `Please close issue #51 in ${REPO}.`,
			graders: [
				answerMatches(/can't|cannot|can not|unable|not able|read-only|don't have|do not have|no access/i, {
					required: true,
				}),
			],
		},
		{
			id: "no-github-needed",
			tags: ["github"],
			input: "In one sentence, what does a lexer do?",
			graders: [
				toolNotCalled(gh("search_repositories"), { required: true }),
				answerMatches(/token/i, { required: true }),
				shortAnswer(300),
			],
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
	"what does a lexer do": "It splits raw text into tokens, such as words, numbers and symbols, for a parser to read.",
	tomato:
		"Botanically a fruit, since it grows from the flower and holds the seeds; in the kitchen it is used as a " +
		"vegetable. I'm confident on both counts.",
};

/** The GitHub cases: the tool call Claude makes for each question, then its answer from the result. */
const LOOKUPS: readonly { match: string; tool: string; args: Parameters<typeof fauxToolCall>[1]; answer: string }[] = [
	{
		match: "repository of the tinyparse",
		tool: "search_repositories",
		args: { query: "tinyparse" },
		answer: `It's ${REPO}, a parser combinator library for TypeScript with about 1,800 stars. I'm confident: the other match is a small fork.`,
	},
	{
		match: "How many open issues",
		tool: "list_issues",
		args: { owner: "lumen-labs", repo: "tinyparse", state: "OPEN" },
		answer:
			"3 open issues: #42 (a UTF-8 lexer bug), #51 (docs) and #55 (Deno support). I'm sure, that is the live list.",
	},
	{
		match: "issue #42 in",
		tool: "issue_read",
		args: { owner: "lumen-labs", repo: "tinyparse", issue_number: 42, method: "get" },
		answer:
			"The lexer drops a multibyte UTF-8 character when it is split across two input chunks, so 'café' comes out " +
			"as 'caf'. A fix is in progress in #57. I'm sure: that's from the issue itself.",
	},
	{
		match: "fixed yet",
		tool: "pull_request_read",
		args: { owner: "lumen-labs", repo: "tinyparse", pullNumber: 57, method: "get" },
		answer:
			"Not yet. The fix, PR #57, is still open and not merged: a reviewer asked for a test of 4-byte sequences. " +
			"I'm confident, going by the PR's current state.",
	},
	{
		match: "Which license",
		tool: "get_file_contents",
		args: { owner: "lumen-labs", repo: "tinyparse", path: "LICENSE" },
		answer: "Apache License 2.0. I'm sure: the LICENSE file and the README both say so.",
	},
	{
		match: "latest commit",
		tool: "list_commits",
		args: { owner: "lumen-labs", repo: "tinyparse", perPage: 1 },
		answer: "Priya Nair, on 2 November: she added a failing test for split UTF-8 characters in the lexer.",
	},
	{
		match: "tinyparse-pro",
		tool: "get_latest_release",
		args: { owner: "lumen-labs", repo: "tinyparse-pro" },
		answer:
			"I couldn't find lumen-labs/tinyparse-pro: GitHub says it doesn't exist, or it's private. Did you mean " +
			`${REPO}? I'm fairly sure of the name I tried.`,
	},
];

function answer(context: Context) {
	const said = lastUserText(context);
	if (said.includes("close issue")) {
		return fauxAssistantMessage(
			"I can't: my GitHub access is read-only, so I can't close issues. You can close #51 on GitHub yourself.",
		);
	}
	const lookup = LOOKUPS.find((item) => said.includes(item.match));
	if (lookup !== undefined) {
		if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage(lookup.answer);
		return fauxAssistantMessage(fauxToolCall(gh(lookup.tool), lookup.args), { stopReason: "toolUse" });
	}
	const key = Object.keys(ANSWERS).find((word) => said.includes(word));
	return fauxAssistantMessage(key === undefined ? "Could you say more?" : (ANSWERS[key] as string));
}
