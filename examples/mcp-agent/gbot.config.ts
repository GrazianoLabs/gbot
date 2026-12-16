// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config for running this agent for real: `pnpm --filter @gbot/example-mcp-agent serve`.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	mcp: {
		// A server on the host, over stdio. It gets only PATH and `env`, none of gbot's secrets.
		recipes: { command: process.execPath, args: ["src/recipes-server.ts"], cwd: "." },
		// GitHub's remote server, read-only, when a token is set (see "MCP servers" in the manual).
		...(process.env.GITHUB_TOKEN === undefined
			? {}
			: {
					github: {
						url: "https://api.githubcopilot.com/mcp/",
						headers: {
							authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
							"x-mcp-toolsets": "repos,issues,pull_requests",
							"x-mcp-readonly": "true",
						},
					},
				}),
	},
});
