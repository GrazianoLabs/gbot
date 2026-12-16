// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config for running this agent for real: `pnpm --filter @gbot/example-outreach-agent serve`, with SendGrid set
// up as in the manual's "Email" section. Secrets come from the environment.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	email: {
		from: process.env.GBOT_EMAIL_FROM ?? "bot@agent.example.com",
		owners: (process.env.GBOT_EMAIL_OWNERS ?? "owner@example.com").split(","),
		send: {
			// Addresses and domains the agent may email without asking. Everyone else needs your approval.
			allow: (process.env.GBOT_EMAIL_ALLOW ?? "").split(",").filter(Boolean),
			perDay: 20,
			perRecipientPerDay: 5,
		},
		// SENDGRID_API_KEY and GBOT_EMAIL_SECRET are read from the environment.
	},
});
