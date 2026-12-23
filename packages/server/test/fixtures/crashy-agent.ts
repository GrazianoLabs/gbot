// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";

/** The same agent in the process that crashes and the one that recovers; only the tool's body differs. */
export function crashyAgent(step: () => Promise<string>) {
	const tool = defineTool({
		name: "step",
		description: "Run the one step of the job.",
		parameters: Type.Object({}),
		replay: "safe",
		execute: async () => ({ output: [{ type: "text", text: await step() }] }),
	});
	return defineAgent({ name: "crashy", model: { provider: "faux", modelId: "faux-1" }, tools: [tool] });
}

export function scriptedModels(responses: FauxResponseStep[]) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, models };
}

export const crashPolicy = {
	catalog: { only: { provider: "faux", modelId: "faux-1" } },
	routes: { primary: { order: ["only"] } },
};
