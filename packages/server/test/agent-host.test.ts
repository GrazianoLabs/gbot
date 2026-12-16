// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentHost } from "../src/index.ts";

function fauxModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, models };
}

const agent = defineAgent({ name: "hello", model: { provider: "faux", modelId: "faux-1" }, instructions: "Be brief." });

describe("AgentHost", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-server-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("answers an input and keeps the conversation across a reopen", async () => {
		const path = join(dir, "hello.sqlite");
		const first = fauxModels();
		first.faux.setResponses([fauxAssistantMessage("Paris.")]);

		const host = await AgentHost.open({ agent, storage: await openNodeSqliteStorage(path), models: first.models });
		const answer = await host.ask("Capital of France?", { requestId: "q1" });
		expect(answer).toMatchObject({ status: "done", text: "Paris." });
		const rootId = host.root.id;
		await host.close();

		const second = fauxModels();
		const reopened = await AgentHost.open({
			agent,
			storage: await openNodeSqliteStorage(path),
			models: second.models,
		});
		expect(reopened.root.id).toBe(rootId);
		// Asking again with the same request ID returns the stored answer; the model is not called again.
		expect(await reopened.ask("Capital of France?", { requestId: "q1" })).toMatchObject({
			status: "done",
			text: "Paris.",
		});
		expect(await reopened.pending()).toEqual([]);
		expect(second.faux.state.callCount).toBe(0);
		await reopened.close();
	});
});
