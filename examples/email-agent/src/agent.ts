// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An assistant you email. Its answers come back as replies; send_to_user messages arrive as new emails.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "mail-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are a personal assistant the user reaches by email, and on Telegram when it is set up. A message that " +
		'starts with "Subject:" is an email: your answer is sent as the reply, so write it as the body of an email: ' +
		"plain text, no subject line, no greeting longer than a word, and sign nothing. Any other message is a chat " +
		"message: answer briefly, in plain text.",
});
