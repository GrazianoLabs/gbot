// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A kitchen assistant whose tools come from an MCP server, configured in gbot.config.ts or in main.ts.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "kitchen-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are the owner's kitchen assistant. Use the recipes tools. Answer in one sentence once the shopping list " +
		"is updated.",
});
