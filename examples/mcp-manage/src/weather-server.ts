// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A small MCP server over stdio: `forecast` (read-only). It wants WEATHER_KEY in its environment, as a real server
// wants its API key, and refuses to start without it.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

if (process.env.WEATHER_KEY !== "wk-example-123") {
	console.error("weather-server: WEATHER_KEY is missing or wrong");
	process.exit(1);
}
const server = new McpServer({ name: "weather", version: "1.0.0" });
server.registerTool(
	"forecast",
	{
		description: "Tomorrow's forecast for a city.",
		inputSchema: { city: z.string() },
		annotations: { readOnlyHint: true },
	},
	async ({ city }) => ({ content: [{ type: "text", text: `${city} tomorrow: 21°C, light wind` }] }),
);
await server.connect(new StdioServerTransport());
