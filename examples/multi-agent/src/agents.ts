// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Two agents for one server: a personal assistant and a researcher. Each has its own storage, routines and channels.
import { defineAgent } from "@gbot/sdk";

export const assistant = defineAgent({
	name: "assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		'You are a personal assistant. A message that starts with "Subject:" is an email: answer with the body of a ' +
		"reply, plain text, signed by nothing. Any other message is a chat message: answer briefly.",
});

export const researcher = defineAgent({
	name: "researcher",
	model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
	instructions:
		"You are a research assistant. Answer questions carefully, say how sure you are, and keep answers short enough " +
		"to read on a phone.",
});
