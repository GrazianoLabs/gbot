// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A stand-in for GitHub's MCP server in read-only mode (toolsets repos, issues and pull_requests), with one made-up
// repository. The tools have the names gbot gives the live server's tools (`mcp__github__<tool>`), so what the model
// learns to call in an eval is what it calls live.
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";

const REPO = "lumen-labs/tinyparse";

const repositories = [
	{
		full_name: REPO,
		description: "A small, fast parser combinator library for TypeScript",
		stargazers_count: 1840,
		license: "Apache-2.0",
		default_branch: "main",
	},
	{ full_name: "kdoe/tinyparse-fork", description: "Fork of tinyparse with a YAML grammar", stargazers_count: 3 },
];

const issues = [
	{ number: 42, state: "open", title: "Lexer drops UTF-8 multibyte characters at chunk boundaries", labels: ["bug"] },
	{ number: 51, state: "open", title: "Docs: example for recursive grammars", labels: ["docs"] },
	{ number: 55, state: "open", title: "Support Deno", labels: ["enhancement"] },
	{ number: 38, state: "closed", title: "Crash on empty input", labels: ["bug"] },
];

const issueBodies: Record<number, string> = {
	42:
		"When input arrives in chunks, a multibyte UTF-8 character split across two chunks is dropped by the lexer. " +
		"Repro: feed 'café' as 'caf\\xc3' + '\\xa9'. Expected 'café', got 'caf'. A fix is in progress in #57.",
	51: "The README has no example of a recursive grammar such as nested lists.",
	55: "Running under Deno fails on the Node-only `Buffer` import in src/lexer.ts.",
	38: "Fixed in 2.3.1: parse('') now returns an empty result.",
};

const pulls = [
	{
		number: 57,
		state: "open",
		merged: false,
		draft: false,
		title: "lexer: buffer partial UTF-8 sequences across chunks (fixes #42)",
		user: "priya-n",
		files: ["src/lexer.ts", "test/lexer.test.ts"],
		reviews: "1 change requested by tweber: add a test for 4-byte sequences",
	},
	{
		number: 58,
		state: "open",
		merged: false,
		draft: true,
		title: "docs: recursive grammar example",
		user: "tweber",
		files: ["README.md"],
	},
	{ number: 53, state: "closed", merged: true, title: "Release 2.3.1", user: "tweber", files: ["package.json"] },
];

const commits = [
	{
		sha: "9f1c2ab",
		author: "Priya Nair",
		date: "2026-11-02T16:40:00Z",
		message: "lexer: add a failing test for split UTF-8",
	},
	{ sha: "71d0e44", author: "Tom Weber", date: "2026-10-28T09:12:00Z", message: "docs: fix typo in README" },
	{ sha: "c3a9b10", author: "Tom Weber", date: "2026-10-20T11:00:00Z", message: "Release 2.3.1" },
];

const files: Record<string, string> = {
	"README.md":
		"# tinyparse\n\nA small, fast parser combinator library for TypeScript.\n\n```ts\nimport { seq, str } from " +
		"'tinyparse';\n```\n\n## License\n\nLicensed under the Apache License 2.0. See LICENSE.\n",
	LICENSE: "Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/\n...",
	"package.json": '{ "name": "tinyparse", "version": "2.3.1", "license": "Apache-2.0" }',
};

const text = (value: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const failed = (message: string) => ({ output: [{ type: "text" as const, text: message }], isError: true });
const repo = { owner: Type.String(), repo: Type.String() };

/** Look a repository up, or say what GitHub says for one that does not exist. */
function known(args: { owner: string; repo: string }): string | undefined {
	return `${args.owner}/${args.repo}`.toLowerCase() === REPO ? undefined : `404 Not Found: ${args.owner}/${args.repo}`;
}

export const githubTools = defineExtension({
	name: "eval.github",
	tools: [
		defineTool({
			name: "mcp__github__search_repositories",
			description: "Search GitHub repositories.",
			parameters: Type.Object({ query: Type.String() }),
			replay: "safe",
			execute: async ({ query }) => {
				const words = query.toLowerCase().split(/\s+/).filter(Boolean);
				const found = repositories.filter((item) =>
					words.some((word) => `${item.full_name} ${item.description}`.toLowerCase().includes(word)),
				);
				return text({ total_count: found.length, items: found });
			},
		}),
		defineTool({
			name: "mcp__github__get_file_contents",
			description: "Get the contents of a file or directory in a repository.",
			parameters: Type.Object({ ...repo, path: Type.Optional(Type.String()), ref: Type.Optional(Type.String()) }),
			replay: "safe",
			execute: async (args) => {
				const missing = known(args);
				if (missing !== undefined) return failed(missing);
				const path = (args.path ?? "").replace(/^\/+/, "");
				if (path === "") return text(Object.keys(files).map((name) => ({ name, type: "file" })));
				const content = files[path];
				return content === undefined ? failed(`404 Not Found: ${path}`) : text({ path, content });
			},
		}),
		defineTool({
			name: "mcp__github__list_issues",
			description: "List issues in a repository. state is OPEN or CLOSED; default OPEN.",
			parameters: Type.Object({ ...repo, state: Type.Optional(Type.String()) }),
			replay: "safe",
			execute: async (args) => {
				const missing = known(args);
				if (missing !== undefined) return failed(missing);
				const state = (args.state ?? "open").toLowerCase();
				return text(issues.filter((issue) => state === "all" || issue.state === state));
			},
		}),
		defineTool({
			name: "mcp__github__issue_read",
			description: "Read an issue. method is get (default) or get_comments.",
			parameters: Type.Object({ ...repo, issue_number: Type.Number(), method: Type.Optional(Type.String()) }),
			replay: "safe",
			execute: async (args) => {
				const missing = known(args);
				if (missing !== undefined) return failed(missing);
				const issue = issues.find((item) => item.number === args.issue_number);
				if (issue === undefined) return failed(`404 Not Found: issue #${args.issue_number}`);
				return text({ ...issue, body: issueBodies[issue.number] });
			},
		}),
		defineTool({
			name: "mcp__github__list_pull_requests",
			description: "List pull requests in a repository. state is open (default), closed or all.",
			parameters: Type.Object({ ...repo, state: Type.Optional(Type.String()) }),
			replay: "safe",
			execute: async (args) => {
				const missing = known(args);
				if (missing !== undefined) return failed(missing);
				const state = (args.state ?? "open").toLowerCase();
				return text(
					pulls
						.filter((pull) => state === "all" || pull.state === state)
						.map(({ number, state, title, user, draft }) => ({ number, state, title, user, draft })),
				);
			},
		}),
		defineTool({
			name: "mcp__github__pull_request_read",
			description: "Read a pull request. method is get (default), get_files or get_reviews.",
			parameters: Type.Object({ ...repo, pullNumber: Type.Number(), method: Type.Optional(Type.String()) }),
			replay: "safe",
			execute: async (args) => {
				const missing = known(args);
				if (missing !== undefined) return failed(missing);
				const pull = pulls.find((item) => item.number === args.pullNumber);
				return pull === undefined ? failed(`404 Not Found: pull request #${args.pullNumber}`) : text(pull);
			},
		}),
		defineTool({
			name: "mcp__github__list_commits",
			description: "List the commits on a branch, newest first.",
			parameters: Type.Object({ ...repo, sha: Type.Optional(Type.String()), perPage: Type.Optional(Type.Number()) }),
			replay: "safe",
			execute: async (args) => {
				const missing = known(args);
				return missing === undefined ? text(commits.slice(0, args.perPage ?? 30)) : failed(missing);
			},
		}),
		defineTool({
			name: "mcp__github__get_latest_release",
			description: "Get the latest release of a repository.",
			parameters: Type.Object(repo),
			replay: "safe",
			execute: async (args) => {
				const missing = known(args);
				return missing === undefined
					? text({ tag_name: "v2.3.1", name: "2.3.1", published_at: "2026-10-20T11:05:00Z" })
					: failed(missing);
			},
		}),
	],
});
