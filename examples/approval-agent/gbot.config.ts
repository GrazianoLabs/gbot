// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config for running this agent for real: `pnpm --filter @gbot/example-approval-agent serve`. Approval requests
// go to the owner on Telegram (with Approve and Deny buttons); set it up as in the manual's "Telegram" section.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	telegram: {
		owners: (process.env.GBOT_TELEGRAM_OWNERS ?? "0").split(",").map(Number),
		webhookUrl: process.env.GBOT_TELEGRAM_WEBHOOK_URL,
	},
	// Gate a tool of an extension too, by name, for example `bash` from CodingTools.
	approvals: { tools: [] },
});
