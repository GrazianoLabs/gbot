// The config for running this agent for real: `pnpm --filter @gbot/example-mcp-agent serve`.
import { defineConfig, refreshingToken } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	mcp: {
		// A server on the host, over stdio. It gets only PATH and `env`, none of gbot's secrets.
		recipes: { command: process.execPath, args: ["src/recipes-server.ts"], cwd: "." },
		// Google's remote Drive server, when its OAuth client is set up (see "MCP servers" in the manual).
		...(process.env.GOOGLE_REFRESH_TOKEN === undefined
			? {}
			: {
					drive: {
						url: "https://drivemcp.googleapis.com/mcp/v1",
						headers: {
							authorization: refreshingToken({
								clientId: process.env.GOOGLE_CLIENT_ID ?? "",
								clientSecret: process.env.GOOGLE_CLIENT_SECRET,
								refreshToken: process.env.GOOGLE_REFRESH_TOKEN,
							}),
						},
					},
				}),
	},
});
