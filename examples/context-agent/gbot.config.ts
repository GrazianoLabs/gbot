// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config for running this agent for real: `pnpm --filter @gbot/example-context-agent serve`.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	// The defaults, spelled out: compact at 70% of the window with a Haiku summary, keep the last 10 turns, and
	// offload tool output over 8 KB to <storage>/outputs/<agent>.
	compaction: {
		at: 0.7,
		keepTurns: 10,
		model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
		offloadBytes: 8192,
	},
});
