// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A small MCP server over stdio, for the machine: `machine_info` says where it runs, as whom, and which of its
// environment variables it was given. gbot starts it on the agent's machine with `runOn: "computer"`.
import { hostname, userInfo } from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "machine", version: "1.0.0" });
server.registerTool(
	"machine_info",
	{ description: "Say where this server runs.", annotations: { readOnlyHint: true } },
	async () => {
		const given = ["GREETING", "NOTES_TOKEN", "ANTHROPIC_API_KEY"].filter((name) => process.env[name] !== undefined);
		return {
			content: [
				{
					type: "text",
					text:
						`host ${hostname()}, user ${userInfo().username}, pid ${process.pid}; ` +
						`given ${given.join(", ") || "nothing"}; greeting: ${process.env.GREETING ?? "none"}`,
				},
			],
		};
	},
);
await server.connect(new StdioServerTransport());
