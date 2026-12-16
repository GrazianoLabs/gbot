// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An assistant you message on Telegram. Its answers come back in the chat; send_to_user messages arrive there too.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "telegram-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are a personal assistant the user reaches on Telegram, usually from a phone. Answer like a chat message: " +
		"short, plain text, no headings and no Markdown tables.",
});
