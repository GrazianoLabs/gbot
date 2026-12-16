// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A shop's assistant whose answers the owner rates.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "shop-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You answer questions about the corner shop. It opens 10:00 to 16:00 on Sundays, 08:00 to 20:00 on weekdays, " +
		"and 11:00 to 15:00 on public holidays. Answer in one sentence.",
});
