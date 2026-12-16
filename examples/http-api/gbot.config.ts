// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config `gbot serve` reads from this directory. Paths are relative to this file.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	// Claude Haiku 5.5 unless GBOT_MODEL names another, such as claude-sonnet-5-5.
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	computer: "local",
	// Keep the token out of this file: GBOT_TOKEN, or a new one printed at each start.
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	router: { batchMs: 800, maxBatch: 4 },
});
