// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// `gbot serve` in this directory runs the on-call agent; `gbot attach` in another terminal follows it.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	// Claude Haiku 5.5 unless GBOT_MODEL names another; `gbot serve --faux` runs offline (it only echoes).
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	computer: "local",
	// Keep the token out of this file: set GBOT_TOKEN in both terminals.
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
});
