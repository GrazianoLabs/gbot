// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config `gbot serve` reads from this directory. For real: behind a Cloudflare Tunnel, with a bot made as in the
// manual's "Telegram" section. Offline: TELEGRAM_API_BASE pointing at `node fake-telegram.ts` (lesson 10 of
// docs/TUTORIAL.md). Secrets come from the environment.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	telegram: {
		// Your Telegram user ID, as a number; message @userinfobot to learn it. Several are separated by commas.
		owners: (process.env.GBOT_TELEGRAM_OWNERS ?? "0").split(",").map(Number),
		// gbot registers the webhook with Telegram at each start.
		webhookUrl: process.env.GBOT_TELEGRAM_WEBHOOK_URL,
		// TELEGRAM_BOT_TOKEN and GBOT_TELEGRAM_SECRET are read from the environment.
	},
});
