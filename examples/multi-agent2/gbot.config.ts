// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The milestone 4 server: the two live agents, mail-assistant (from examples/email-agent) and researcher (from
// examples/multi-agent), on one server behind a Cloudflare Tunnel. `gbot serve` in this directory (`gbot serve --faux`
// for echo models, offline). Each channel and extra turns on when its secret is set: email with SENDGRID_API_KEY (one
// Inbound Parse URL, routed by recipient), Telegram for mail-assistant with TELEGRAM_BOT_TOKEN, GitHub's read-only MCP
// server for the researcher with GITHUB_TOKEN, and Honeycomb telemetry with HONEYCOMB_API_KEY. Addresses and owners
// come from the environment too, so the same file runs on any machine.
import { defineConfig, honeycomb } from "@gbot/server";
import mailAssistant from "../email-agent/src/agent.ts";
import { researcher } from "../multi-agent/src/agents.ts";

const owners = (process.env.GBOT_EMAIL_OWNERS ?? "you@example.com").split(",");
const model = { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" };
// Email only with a SendGrid key: without one, the agents still answer over HTTP.
const email = (from: string, fromName: string) =>
	process.env.SENDGRID_API_KEY ? { email: { from, fromName, owners } } : {};

export default defineConfig({
	storage: ".data",
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	...(process.env.HONEYCOMB_API_KEY ? { telemetry: { otlp: honeycomb() } } : {}),
	agents: [
		{
			agent: mailAssistant,
			model,
			...email(process.env.GBOT_EMAIL_FROM ?? "bot@agent.example.com", "gbot-assistant"),
			...(process.env.TELEGRAM_BOT_TOKEN
				? {
						telegram: {
							owners: (process.env.GBOT_TELEGRAM_OWNERS ?? "").split(",").map(Number),
							// With several agents the path names the agent: /v1/telegram/mail-assistant/webhook.
							webhookUrl: process.env.GBOT_TELEGRAM_WEBHOOK_URL,
						},
					}
				: {}),
		},
		{
			agent: researcher,
			model: { provider: "anthropic", modelId: process.env.GBOT_RESEARCH_MODEL ?? model.modelId },
			...email(process.env.GBOT_RESEARCH_FROM ?? "research@agent.example.com", "gbot-researcher"),
			// GitHub's remote MCP server, read-only on GitHub's side (X-MCP-Readonly), when GITHUB_TOKEN is set.
			...(process.env.GITHUB_TOKEN
				? {
						mcp: {
							github: {
								url: "https://api.githubcopilot.com/mcp/",
								headers: {
									authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
									"x-mcp-toolsets": "repos,issues,pull_requests",
									"x-mcp-readonly": "true",
								},
							},
						},
					}
				: {}),
		},
	],
});
