// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The agent this example's server hosts.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are a concise assistant running inside gbot. Answer in one or two sentences. When several messages arrive " +
		"together, answer them together.",
});
