// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config for running this agent for real: `pnpm --filter @gbot/example-feedback-agent serve`. Rate its answers
// with the Telegram buttons, a +1 or -1 email reply, or `POST /v1/feedback`; then
// `pnpm --filter @gbot/example-feedback-agent sft` writes the well-rated turns as SFT JSONL, and
// `pnpm --filter @gbot/example-feedback-agent capture <turn> --out captured.ts` makes a badly rated turn a case.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	// Each night at 03:00, Haiku 5.5 judges a tenth of yesterday's turns; it counts against the budget.
	feedback: { emailHint: true, judge: { sample: 0.1 } },
	budget: { dailyUsd: 2 },
});
