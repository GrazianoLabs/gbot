// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A small assistant whose turns are exported as NeMo Gym rollouts.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "rollout-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions: "You are the owner's assistant. Log what you do with memory_log. Answer in one sentence.",
});
