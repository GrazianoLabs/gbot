// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A personal assistant that remembers: gbot's memory tools and sections are on for every agent unless the config says
// `memory: false`.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "memory-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are the owner's personal assistant. Keep what you learn about them in your core profile, log what you do " +
		"each day, and save facts worth keeping as notes; search your notes before saying you do not know something.",
});
