// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { defineAgent } from "@gbot/sdk";
import { describe, expect, it } from "vitest";
import { captureCase, ROLLOUT_SCHEMA, type Rollout, replaySuite, turnInputs } from "../src/index.ts";

const agent = defineAgent({
	name: "shop",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions: "Answer.",
});

/** A turn whose request holds these owner messages, the last one its own. */
function turn(index: number, users: readonly string[], extra: Partial<Rollout["gbot"]> = {}): Rollout {
	return {
		schema: ROLLOUT_SCHEMA,
		responses_create_params: {
			input: [
				{ type: "message", role: "developer", content: [{ type: "input_text", text: "Answer." }] },
				...users.map((text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] })),
			],
			tools: [],
			model: "claude-haiku-5-5",
			parallel_tool_calls: true,
		},
		response: {
			id: `r${index}`,
			object: "response",
			created_at: 0,
			model: "claude-haiku-5-5",
			status: "completed",
			output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
			usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
		},
		reward: null,
		agent_ref: { type: "responses_api_agents", name: "shop" },
		gbot: {
			agent: "shop",
			conversation_id: "1",
			turn_index: index,
			input_entry_id: index,
			trigger: "message",
			channels: ["telegram"],
			started_at: "2026-11-03T10:00:00.000Z",
			ended_at: "2026-11-03T10:00:01.000Z",
			compacted: false,
			requests: [],
			signals: { tool_calls: 0, tool_errors: 0, unanswered: false, error: false },
			email_bodies_dropped: false,
			...extra,
		},
	};
}

describe("replaying live traffic", () => {
	it("makes a case per answered message, with context, tags, and no routines, helpers or copies", () => {
		const rollouts = [
			turn(0, ["a"]),
			turn(1, ["a", "b"]),
			turn(2, ["a", "b", "c"]),
			turn(3, [], { trigger: "routine", routine: "daily" }),
			turn(4, ["help me"], { trigger: "helper" }),
			turn(5, ["b", "c"], { user: "ann", channels: ["email"] }),
			turn(6, ["a", "b", "c"]),
		];
		expect(turnInputs(rollouts[2] as Rollout, 1)).toEqual(["b", "c"]);
		const suite = replaySuite(rollouts, { agent, context: 1 });
		expect(suite.name).toBe("shop-replay");
		expect(suite.cases.map((c) => [c.id, c.input])).toEqual([
			["turn-0", ["a"]],
			["turn-1", ["a", "b"]],
			["turn-2", ["b", "c"]],
			["ann-turn-5", ["b", "c"]],
		]);
		expect(suite.cases[3]?.tags).toEqual(["day:2026-11-03", "channel:email", "user:ann"]);
		expect(suite.graders?.map((g) => [g.name, g.weight, g.required, g.passAt])).toEqual([
			["answered", 0, true, 1],
			["judge", 1, true, 0.8],
		]);
		expect(replaySuite(rollouts, { agent, maxCases: 2 }).cases.map((c) => c.id)).toEqual(["turn-2", "ann-turn-5"]);
		expect(() => replaySuite([rollouts[3] as Rollout], { agent })).toThrow(/no live turns/);
	});

	it("captures a case with the same inputs as before", () => {
		const text = captureCase(turn(2, ["a", "b", "c", "d"]), { agent: "shop", configImport: "./gbot.config.ts" });
		expect(text).toContain('"b",');
		expect(text).not.toContain('"a",');
	});
});
