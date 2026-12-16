// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An agent module for the gbot CLI: `gbot chat <this file>` hosts the default export.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "chat",
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions: "You are a concise assistant running inside gbot. Answer in one or two sentences.",
});
