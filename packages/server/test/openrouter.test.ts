// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { type OpenRouterSettings, openRouterProvider, reprice, validateOpenRouter } from "../src/openrouter.ts";

it("rejects malformed or empty restrictions before dispatch", () => {
	for (const input of [
		{ routing: { zdr: "no" } },
		{ routing: { only: [] } },
		{ routing: { data_collection: "sometimes" } },
		{ routing: { max_price: { prompt: -1 } } },
		{ autoRouter: { allowedModels: [] } },
		{ autoRouter: { allowedModels: [" "] } },
	]) {
		expect(() => validateOpenRouter(input as OpenRouterSettings, "test")).toThrow();
	}
});
it("checks fallback variants against inclusions and exclusions", () => {
	const autoRouter = { allowedModels: ["qwen/qwen3.5-*"], excludedModels: ["qwen/*-9b"] };
	expect(() => openRouterProvider("ok", { autoRouter, fallbacks: ["qwen/qwen3.5-35b:nitro"] })).not.toThrow();
	for (const model of ["qwen/qwen3.5-9b:floor", "qwen/qwen3x5-35b", "openrouter/auto", "other/model:exacto"]) {
		expect(() => openRouterProvider("bad", { autoRouter, fallbacks: [model] })).toThrow(/disallowed/);
	}
});
it("keeps reported zero, estimates separately and marks an unresolved model", () => {
	const models = openRouterProvider().getModels();
	const byId = new Map(models.map((m) => [m.id, m]));
	const asked = byId.get("openrouter/auto")!;
	const message = {
		responseModel: "google/gemini-3.7-flash",
		usage: {
			input: 1000,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1001,
			cost: { totalFromProvider: true, total: 0 },
		},
	} as AssistantMessage;
	reprice(message, asked, byId);
	expect(message.usage.cost).toMatchObject({ total: 0, source: "provider", estimatedUsd: expect.any(Number) });
	message.usage.cost.totalFromProvider = false;
	message.responseModel = "missing/model";
	const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		reprice(message, asked, byId);
		expect(message.usage.cost).toMatchObject({ source: "unknown" });
		expect(warn).toHaveBeenCalled();
	} finally {
		warn.mockRestore();
	}
});
