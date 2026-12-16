// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config for serving this agent to NeMo Gym: `pnpm --filter @gbot/example-gym-endpoint serve`, with a Gym
// resources server on GYM_VERIFY_URL (default http://127.0.0.1:8000). Point Gym's agent at
// http://127.0.0.1:8080/v1/agents/capitals/gym/run with `Authorization: Bearer $GBOT_TOKEN`.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	gym: { verifyUrl: process.env.GYM_VERIFY_URL ?? "http://127.0.0.1:8000" },
});
