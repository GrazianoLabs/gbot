// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An on-call agent with one slow tool, so there is something to watch: each check takes a few seconds, prints progress
// as it goes, and stops early when the call is interrupted.
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";

/** How long one check takes, in ms. GBOT_CHECK_MS changes it. */
const CHECK_MS = Number(process.env.GBOT_CHECK_MS ?? 3_000);

const HEALTH: Record<string, string> = {
	api: "healthy, p95 120 ms",
	billing: "degraded: 3% of payments time out",
	search: "healthy, index 4 minutes old",
};

export const checkService = defineTool({
	name: "check_service",
	description: `Check one service's health: ${Object.keys(HEALTH).join(", ")}. Takes a few seconds.`,
	parameters: Type.Object({ name: Type.String({ description: "The service's name." }) }),
	execute: async ({ name }, api, context) => {
		for (let step = 1; step <= 3; step++) {
			if (context.abortSignal?.aborted) break;
			api.output(`probe ${step}/3 of ${name}...\n`);
			await new Promise<void>((done) => {
				const timer = setTimeout(done, CHECK_MS / 3);
				context.abortSignal?.addEventListener("abort", () => {
					clearTimeout(timer);
					done();
				});
			});
		}
		const health = HEALTH[name];
		return {
			output: [{ type: "text", text: health === undefined ? `No service named ${name}.` : `${name}: ${health}` }],
			isError: health === undefined,
		};
	},
});

export default defineAgent({
	name: "on-call",
	// Claude Haiku 5.5 unless GBOT_MODEL names another.
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions:
		"You watch the company's services. Check what the user asks about with check_service, one call per service, " +
		"then answer in two or three short sentences.",
	tools: [checkService],
});
