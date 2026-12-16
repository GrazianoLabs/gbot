// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An operations assistant whose tool returns long logs. gbot keeps its context in bounds: output over 8 KB goes to a
// file (the model reads it with `output_read`), and long conversations are summarized at 70% of the window.
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";

/** Today's log of the web servers: 600 lines, one of them an error. */
export const LOG = Array.from({ length: 600 }, (_, index) => {
	const time = `09:${String(Math.floor(index / 10)).padStart(2, "0")}:${String((index % 10) * 6).padStart(2, "0")}`;
	return index === 437
		? `${time} web-3 ERROR upstream payments.internal timed out after 30s (order 88213)`
		: `${time} web-${(index % 4) + 1} INFO GET /api/orders 200 ${20 + (index % 37)}ms`;
}).join("\n");

const Logs = defineExtension({
	name: "ops.logs",
	tools: [
		defineTool({
			name: "fetch_logs",
			description: "Fetch today's log of the web servers.",
			parameters: Type.Object({}),
			replay: "safe",
			execute: async () => ({ output: [{ type: "text" as const, text: LOG }] }),
		}),
	],
});

export default defineAgent({
	name: "ops-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are the owner's operations assistant. Answer in one or two sentences. When tool output is cut, read the " +
		"part you need with output_read.",
	extensions: [Logs],
});
