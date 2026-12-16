// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config for running the care agent for real. Start the CRM first (`pnpm crm`, with CRM_TOKEN set), then
// `pnpm serve`. Subscribers talk to the agent through the operator's app, each with an API token of their own; the
// supervisor approves credits on Telegram or through the API.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

/** What a subscriber's conversation may use: the CRM, their own profile and the skills. No shared notes or logs. */
export const SUBSCRIBER_TOOLS = [
	"mcp__crm__verify_subscriber",
	"mcp__crm__get_account",
	"mcp__crm__get_billing",
	"mcp__crm__get_entitlements",
	"mcp__crm__resend_entitlements",
	"mcp__crm__send_payment_link",
	"mcp__crm__open_ticket",
	"mcp__crm__issue_credit",
	"memory_profile",
	"skill_load",
	"send_to_user",
];

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	// With a bot token, the supervisor's approval requests also go to Telegram (see the manual's "Telegram" section);
	// without one, the supervisor answers them through the API.
	...(process.env.TELEGRAM_BOT_TOKEN === undefined
		? {}
		: { telegram: { webhookUrl: process.env.GBOT_TELEGRAM_WEBHOOK_URL } }),
	mcp: {
		crm: {
			url: process.env.CRM_MCP_URL ?? "http://127.0.0.1:8091/mcp",
			headers: { authorization: `Bearer ${process.env.CRM_TOKEN}` },
			// Lookups and routine fixes run at once; credits wait for a supervisor (below).
			approval: "none",
		},
	},
	approvals: { tools: ["mcp__crm__issue_credit"], timeoutMs: 30 * 60_000 },
	memory: { skills: "skills" },
	users: {
		supervisor: {
			role: "owner",
			token: process.env.GBOT_TOKEN_SUPERVISOR,
			telegram: (process.env.GBOT_TELEGRAM_SUPERVISOR ?? "").split(",").filter(Boolean).map(Number),
		},
		// One entry per subscriber, made by the operator's provisioning; two here.
		giulia: { token: process.env.GBOT_TOKEN_GIULIA, budget: { dailyUsd: 0.5 } },
		tomas: { token: process.env.GBOT_TOKEN_TOMAS, budget: { dailyUsd: 0.5 } },
	},
	roles: { member: { tools: { allow: SUBSCRIBER_TOOLS } } },
});
