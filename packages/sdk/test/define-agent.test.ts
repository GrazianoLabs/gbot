// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { defineTask, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { agentChoices, agentExtension, defineAgent } from "../src/index.ts";

const echo = defineTool({
	name: "echo",
	description: "Echo the text back",
	parameters: Type.Object({ text: Type.String() }),
	execute: async (args) => ({ output: [{ type: "text", text: args.text }] }),
});

const Noop = defineTask<null, { phase: "run" }, null>({
	name: "test.noop",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

describe("defineAgent", () => {
	it("rejects names that cannot name storage", () => {
		expect(() => defineAgent({ name: "Bad Name", model: { provider: "faux", modelId: "m" } })).toThrow(TypeError);
	});

	it("compiles to pi-durable agent choices with the agent's own extension last", () => {
		const agent = defineAgent({
			name: "assistant",
			model: { provider: "anthropic", modelId: "claude-opus-5-5" },
			instructions: "Be brief.",
			tools: [echo],
			tasks: [Noop],
		});
		const choices = agentChoices(agent);
		expect(choices.model).toEqual({ provider: "anthropic", modelId: "claude-opus-5-5" });
		expect(choices.instructions).toBe("Be brief.");
		expect(Array.isArray(choices.extensions) && choices.extensions.at(-1)?.name).toBe("gbot.agent.assistant");
		expect(agentExtension(agent)).toBe(agentExtension(agent));
		expect(agentExtension(agent).tools?.map((tool) => tool.name)).toEqual(["echo"]);
		expect(agentExtension(agent).tasks?.map((task) => task.definition.name)).toEqual(["test.noop"]);
	});
});
