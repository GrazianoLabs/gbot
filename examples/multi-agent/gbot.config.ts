// One server, two agents: `pnpm --filter @gbot/example-multi-agent serve`, behind a Cloudflare Tunnel. Both share the
// SendGrid domain and its one Inbound Parse URL: mail to GBOT_EMAIL_FROM reaches the assistant, mail to
// GBOT_RESEARCH_FROM the researcher. Only the assistant has a Telegram bot. Secrets come from the environment.
import { defineConfig } from "@gbot/server";
import { assistant, researcher } from "./src/agents.ts";

const owners = (process.env.GBOT_EMAIL_OWNERS ?? "you@example.com").split(",");

export default defineConfig({
	storage: ".data",
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	agents: [
		{
			agent: assistant,
			model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
			email: { from: process.env.GBOT_EMAIL_FROM ?? "bot@agent.example.com", owners },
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
			email: { from: process.env.GBOT_RESEARCH_FROM ?? "research@agent.example.com", owners },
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
