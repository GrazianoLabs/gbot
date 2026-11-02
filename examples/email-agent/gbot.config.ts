// The config for running this agent for real: `pnpm --filter @gbot/example-email-agent serve`, behind a Cloudflare
// Tunnel, with SendGrid set up as in the manual's "Email" section (and optionally a Telegram bot). Secrets come from the environment.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	email: {
		from: process.env.GBOT_EMAIL_FROM ?? "bot@agent.example.com",
		// The sender's display name; the default is the agent's name, "mail-assistant".
		fromName: process.env.GBOT_EMAIL_NAME ?? "gbot-assistant",
		owners: (process.env.GBOT_EMAIL_OWNERS ?? "you@example.com").split(","),
		// SENDGRID_API_KEY and GBOT_EMAIL_SECRET are read from the environment.
	},
	// The same assistant on Telegram too, when a bot token is set: see the manual's "Telegram" section.
	...(process.env.TELEGRAM_BOT_TOKEN
		? {
				telegram: {
					owners: (process.env.GBOT_TELEGRAM_OWNERS ?? "").split(",").map(Number),
					webhookUrl: process.env.GBOT_TELEGRAM_WEBHOOK_URL,
				},
			}
		: {}),
});
