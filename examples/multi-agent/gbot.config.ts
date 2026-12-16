// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// One server, two agents: `gbot serve` in this directory (`gbot serve --faux` for echo models, offline). Over HTTP each
// agent answers under /v1/agents/<name>/. With SENDGRID_API_KEY set, both also take email, behind a Cloudflare Tunnel:
// they share the SendGrid domain and its one Inbound Parse URL, and mail to GBOT_EMAIL_FROM reaches the assistant, mail
// to GBOT_RESEARCH_FROM the researcher. Only the assistant has a Telegram bot. Secrets come from the environment.
import { defineConfig } from "@gbot/server";
import { assistant, researcher } from "./src/agents.ts";

const owners = (process.env.GBOT_EMAIL_OWNERS ?? "you@example.com").split(",");
// Email only with a SendGrid key: without one, the agents still answer over HTTP.
const email = (from: string) => (process.env.SENDGRID_API_KEY ? { email: { from, owners } } : {});

export default defineConfig({
	storage: ".data",
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	agents: [
		{
			agent: assistant,
			model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
			...email(process.env.GBOT_EMAIL_FROM ?? "bot@agent.example.com"),
			...(process.env.TELEGRAM_BOT_TOKEN
				? {
						telegram: {
							owners: (process.env.GBOT_TELEGRAM_OWNERS ?? "").split(",").map(Number),
							// With several agents the path names the agent: /v1/telegram/assistant/webhook.
							webhookUrl: process.env.GBOT_TELEGRAM_WEBHOOK_URL,
						},
					}
				: {}),
		},
		{
			agent: researcher,
			model: { provider: "anthropic", modelId: process.env.GBOT_RESEARCH_MODEL ?? "claude-haiku-5-5" },
			...email(process.env.GBOT_RESEARCH_FROM ?? "research@agent.example.com"),
			routines: [
				{
					name: "digest",
					cron: "0 9 * * 1",
					prompt: "Send me, with send_to_user, three things worth reading this week in your field.",
				},
			],
		},
	],
});
