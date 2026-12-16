// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An office assistant with a library of skills, each for one domain. Only the skills' names and descriptions are in
// its prompt; it loads a skill's instructions, and the files that come with it, when a task calls for one.
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "office-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are the owner's office assistant. Before you start a task, look at your list of skills: when one fits, " +
		"load it with skill_load and follow it exactly. Be brief.",
	extensions: [CodingTools], // read, write, edit and bash on the agent's computer, where a skill's scripts run
});
