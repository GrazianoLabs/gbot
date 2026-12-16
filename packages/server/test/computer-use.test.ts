// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { computerUse, fakeDesktop, NOT_EXECUTED } from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { describe, expect, it } from "vitest";
import { AgentHost } from "../src/index.ts";

type Results = { toolName: string; isError: boolean; content: { type: string; text?: string; mimeType?: string }[] }[];

function setup() {
	const desktop = fakeDesktop();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const agent = defineAgent({
		name: "clicker",
		model: { provider: "faux", modelId: "faux-1" },
		extensions: [computerUse({ name: `test.computer-use.${Math.random()}`, desktop: () => desktop })],
	});
	const seen: Results[] = [];
	const results = (context: { messages: readonly { role: string }[] }) => {
		const round: Results = [];
		for (const message of [...context.messages].reverse()) {
			if (message.role !== "toolResult") break;
			round.unshift(message as unknown as Results[number]);
		}
		seen.push(round);
	};
	return { desktop, faux, models, agent, seen, results };
}

describe("ComputerUse", () => {
	it("runs a batch in order and returns a screenshot", async () => {
		const { desktop, faux, models, agent, seen, results } = setup();
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("left_click", { coordinate: [640, 60] }),
					fauxToolCall("type", { text: "pictures of cats" }),
					fauxToolCall("key", { text: "Enter" }),
					fauxToolCall("screenshot", {}),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				results(context);
				return fauxAssistantMessage("Searched.");
			},
		]);
		const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models });
		try {
			expect(await host.ask("Search for cats.")).toMatchObject({ status: "done", text: "Searched." });
		} finally {
			await host.close();
		}
		expect(desktop.actions).toEqual(["left_click 640,60", 'type "pictures of cats"', "key Return", "screenshot"]);
		const round = seen[0] ?? [];
		expect(round.map((result) => [result.toolName, result.isError])).toEqual([
			["left_click", false],
			["type", false],
			["key", false],
			["screenshot", false],
		]);
		expect(round[0]?.content).toEqual([{ type: "text", text: "OK" }]);
		expect(round[3]?.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
	});

	it("skips the rest of a batch after a failed action, and runs the next batch", async () => {
		const { desktop, faux, models, agent, seen, results } = setup();
		desktop.failNext("xdotool failed with exit code 1: Can't open display");
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("left_click", { coordinate: [1, 2] }), fauxToolCall("type", { text: "never typed" })],
				{ stopReason: "toolUse" },
			),
			(context) => {
				results(context);
				return fauxAssistantMessage(fauxToolCall("cursor_position", {}), { stopReason: "toolUse" });
			},
			(context) => {
				results(context);
				return fauxAssistantMessage("Done.");
			},
		]);
		const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models });
		try {
			expect(await host.ask("Click.")).toMatchObject({ status: "done", text: "Done." });
		} finally {
			await host.close();
		}
		expect(seen[0]?.map((result) => [result.isError, result.content[0]?.text])).toEqual([
			[true, "xdotool failed with exit code 1: Can't open display"],
			[true, NOT_EXECUTED],
		]);
		expect(seen[1]?.map((result) => [result.isError, result.content[0]?.text])).toEqual([[false, "X=640, Y=400"]]);
		expect(desktop.actions).toEqual(["cursor_position"]);
	});
});
