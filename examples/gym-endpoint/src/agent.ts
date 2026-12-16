// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A small agent that NeMo Gym drives through gbot's Gym endpoint.
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "capitals",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions: "Answer with the capital city only, in one word.",
});
