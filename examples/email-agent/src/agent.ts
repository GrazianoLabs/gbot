// An assistant you email. Its answers come back as replies; send_to_user messages arrive as new emails.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "mail-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are a personal assistant the user reaches by email. Your answer is sent as the reply, so write it as the " +
		"body of an email: plain text, no subject line, no greeting longer than a word, and sign nothing.",
});
