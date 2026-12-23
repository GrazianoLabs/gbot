// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { HookApi } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { routeJobs } from "../src/generation-routing.ts";

const model = (modelId: string) => ({ provider: "faux", modelId });
const policy = { catalog: { a: model("a"), b: model("b") }, routes: { primary: { order: ["a", "b"] } } };

function fixture(status: number, partial = false) {
	const models = createModels();
	models.setProvider(fauxProvider({ provider: "faux", models: [{ id: "a" }, { id: "b" }] }).provider);
	const calls: string[] = [];
	const records = new Map<string, unknown>();
	const api = {
		taskId: "request-1",
		now: () => 123,
		memo: (async (key: string, ...args: unknown[]) => {
			if (args.length === 2 && !records.has(key)) records.set(key, args[0]);
			return records.get(key);
		}) as HookApi["memo"],
	};
	const stream: Models["streamSimple"] = (selected, _transcript, options) => {
		calls.push(selected.id);
		const events = createAssistantMessageEventStream();
		const first = selected.id === "a";
		void options?.onResponse?.({ status: first ? status : 200, headers: {} }, selected);
		const message = fauxAssistantMessage(first ? "" : "ok", { stopReason: first ? "error" : "stop" });
		if (first) {
			message.content = [];
			message.errorMessage = "429 untrusted provider text";
			if (partial) events.push({ type: "start", partial: fauxAssistantMessage("partial") });
		}
		message.model = selected.id;
		events.end(message);
		return events;
	};
	const base = new Proxy(models, {
		get(target, key) {
			return key === "streamSimple" ? stream : Reflect.get(target, key, target);
		},
	});
	const run = (over = false, current = policy) =>
		routeJobs(base, current, () => over)!(
			"reviewer",
			api,
			BACKGROUND_CONTEXT,
		)(models.getModel("faux", "a")!, { messages: [] });
	return { calls, records, run };
}
it.each([400, 401, 403, 408, 500, 504, 200])(
	"does not advance on HTTP %i or text resembling a rate limit",
	async (status) => {
		const { calls, run } = fixture(status);
		expect((await run()).stopReason).toBe("error");
		expect(calls).toEqual(["a"]);
	},
);
it("stops on partial output even with a capacity status", async () => {
	const { calls, run } = fixture(503, true);
	await run();
	expect(calls).toEqual(["a"]);
});
it("resumes at the first unclaimed candidate and never repeats a settled attempt", async () => {
	const { calls, records, run } = fixture(429);
	await run(true);
	expect(calls).toEqual(["a"]);
	expect(records.get("gbot.route.1.result")).toMatchObject({ advance: true, status: 429 });
	expect((await run()).stopReason).toBe("stop");
	await run();
	expect(calls).toEqual(["a", "b"]);
});
it("does not replay a stored route after a revocation", async () => {
	const { calls, run } = fixture(503);
	await run(true);
	await run(false, { ...policy, routes: { primary: { order: ["a"] } } });
	expect(calls).toEqual(["a"]);
});
