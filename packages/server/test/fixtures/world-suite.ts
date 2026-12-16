// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A suite with a world, which runChaos() refuses.
import { defineAgent } from "@gbot/sdk";
import { answered, defineSuite } from "../../src/index.ts";

export default defineSuite({
	name: "world",
	agent: defineAgent({ name: "a", model: { provider: "faux", modelId: "faux-1" } }),
	world: {},
	cases: [{ id: "a", input: "hi", graders: [answered()] }],
});

export function fauxModels() {
	throw new Error("not used");
}
