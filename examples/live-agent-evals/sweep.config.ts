// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config `gbot eval sweep` reads to reach the local models: the llama.cpp server on the GPU machine, which serves
// one of them at a time: a base model (qwen3.5-9b, nemotron-3-nano-4b) or a fine-tune (qwen3.5-9b-r1,
// nemotron-3-nano-4b-n1). The agent is only there because a config needs one; the suites bring their own.
// GBOT_LOCAL_URL points it at another server, and LLAMA_API_KEY is the key it wants (llama-server reads LLAMA_API_KEY
// from its environment too).
//
//   gbot eval sweep src/mail-assistant.suite.ts src/researcher.suite.ts --config sweep.config.ts \
//     --variants local/qwen3.5-9b-r1,claude-haiku-5-5
import { agent } from "./src/mail-assistant.suite.ts";

export default {
	agent,
	providers: {
		local: {
			baseUrl: process.env.GBOT_LOCAL_URL ?? "http://192.168.1.50:8002/v1",
			...(process.env.LLAMA_API_KEY ? { apiKey: process.env.LLAMA_API_KEY } : {}),
			models: [
				{ id: "qwen3.5-9b", contextWindow: 32768 },
				{ id: "qwen3.5-9b-r1", contextWindow: 32768 },
				{ id: "nemotron-3-nano-4b", contextWindow: 32768 },
				{ id: "nemotron-3-nano-4b-n1", contextWindow: 32768 },
			],
		},
	},
};
