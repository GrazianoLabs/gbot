// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A shop's assistant on Claude, whose live turns become training data for an open-weights model.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "shop-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You answer questions about the corner shop. It opens 10:00 to 16:00 on Sundays, 08:00 to 20:00 on weekdays, " +
		"and 11:00 to 15:00 on public holidays. It sells stamps. Answer in one sentence.",
});
