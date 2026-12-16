// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, type EntryRecord, MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	defineConfig,
	exportAgentRollouts,
	type Gbot,
	LIMIT_ENTRY,
	type LimitRecord,
	type MessageStatus,
	type Rollout,
	resolveConfig,
	startGbot,
	type TurnLimits,
} from "../src/index.ts";

let dug = 0;
const dig = defineTool({
	name: "dig",
	description: "Dig one level deeper.",
	parameters: Type.Object({}),
	execute: async () => {
		dug++;
		return { output: [{ type: "text", text: `level ${dug}` }] };
	},
});

const agent = defineAgent({ name: "digger", model: { provider: "faux", modelId: "faux-1" }, tools: [dig] });

/**
 * A model that digs as its last message says: `dig forever` calls the tool at every request, `dig N` calls it N times,
 * one call a request, and `dig N at once` asks for N calls in one request. Anything else is answered at once.
 */
function scriptedModels(): { models: Models; requests: () => number } {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	let requests = 0;
	const respond = (context: { messages: unknown[] }) => {
		requests++;
		const messages = (context.messages as { role: string; content: unknown }[]).filter((m) => m.role !== "system");
		const text = (content: unknown) =>
			typeof content === "string"
				? content
				: (content as { text?: string }[]).map((block) => block.text ?? "").join("");
		const lastUser = messages.findLast((message) => message.role === "user");
		const asked = text(lastUser?.content);
		const done = messages
			.slice(messages.lastIndexOf(lastUser as never))
			.filter((m) => m.role === "toolResult").length;
		if (asked === "ask a helper") {
			if (done === 0) {
				const args = { action: "start", name: "scout", task: "dig forever", wait: true };
				return fauxAssistantMessage(fauxToolCall("helper", args), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage(`the helper said: ${text(messages.at(-1)?.content)}`);
		}
		const batch = /^dig (\d+) at once$/.exec(asked);
		if (batch !== null && done === 0) {
			return fauxAssistantMessage(
				Array.from({ length: Number(batch[1]) }, () => fauxToolCall("dig", {})),
				{ stopReason: "toolUse" },
			);
		}
		const count = asked === "dig forever" ? Number.POSITIVE_INFINITY : Number(/^dig (\d+)$/.exec(asked)?.[1] ?? 0);
		if (done < count) return fauxAssistantMessage(fauxToolCall("dig", {}), { stopReason: "toolUse" });
		return fauxAssistantMessage(`done after ${done} dig(s)`);
	};
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([respond]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Provider;
	const models = createModels();
	models.setProvider(provider);
	return { models, requests: () => requests };
}

describe("turn limits", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let requests: () => number;
	beforeEach(async () => {
		dug = 0;
		dir = await mkdtemp(join(tmpdir(), "gbot-limits-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(limits: TurnLimits | undefined, onDisk = false, helpers = false): Promise<Gbot> {
		const scripted = scriptedModels();
		requests = scripted.requests;
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: "127.0.0.1:0" },
					router: { batchMs: 0 },
					memory: false,
					...(helpers ? {} : { helpers: false as const }),
					review: false,
					compaction: false,
					...(limits === undefined ? {} : { limits }),
				},
				dir,
			),
			{ models: scripted.models, ...(onDisk ? {} : { storage: new MemoryStorage() }) },
		);
		return gbot;
	}

	async function ask(text: string): Promise<MessageStatus> {
		const id = (gbot as Gbot).router.accept({ channel: "test", text });
		return (await (gbot as Gbot).router.wait(id)) as MessageStatus;
	}

	async function entries(): Promise<readonly EntryRecord[]> {
		const host = (gbot as Gbot).host;
		return (await host.root.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT)).items;
	}

	it("leaves a turn within its limits alone", async () => {
		await start({ maxSteps: 4, maxToolCalls: 3 });
		expect(await ask("dig 3")).toMatchObject({ status: "done", text: "done after 3 dig(s)" });
		expect(dug).toBe(3);
		expect(requests()).toBe(4);
	});

	it("ends a turn that has made its model requests without an answer, before the next tools run", async () => {
		await start({ maxSteps: 3 });
		const status = await ask("dig forever");
		expect(status).toMatchObject({
			status: "unanswered",
			reason: "step_limit",
			detail: "the turn made its 3 model requests without a final answer",
		});
		// Three requests, and the calls of the third were not run.
		expect(requests()).toBe(3);
		expect(dug).toBe(2);
		const record = (await entries()).find((entry) => entry.kind === LIMIT_ENTRY)?.data as LimitRecord;
		expect(record).toMatchObject({ reason: "step_limit", limit: 3, steps: 3, toolCalls: 3 });
		// The conversation takes the next message as usual.
		expect(await ask("hello")).toMatchObject({ status: "done", text: "done after 0 dig(s)" });
		expect(await ask("dig 1")).toMatchObject({ status: "done", text: "done after 1 dig(s)" });
	});

	it("exports a turn a limit ended as a rollout, with the limit and what the turn did", async () => {
		await start({ maxSteps: 3 });
		await ask("dig forever");
		await ask("dig 1");
		const host = (gbot as Gbot).host;
		const { rollouts, skipped } = await exportAgentRollouts(host.harness, host.root, { agent: "digger" });
		expect(skipped).toBe(0);
		expect(rollouts).toHaveLength(2);
		const [capped, next] = rollouts as [Rollout, Rollout];
		expect(capped.gbot.limit).toEqual({ reason: "step_limit", limit: 3 });
		expect(capped.gbot.signals).toMatchObject({ tool_calls: 2, unanswered: true });
		// The two requests whose calls ran are there with their results; the third, whose calls did not run, is not.
		expect(capped.gbot.requests).toHaveLength(2);
		const types = capped.response.output.map((item) => item.type);
		expect(types.filter((type) => type === "function_call")).toHaveLength(2);
		expect(types.filter((type) => type === "function_call_output")).toHaveLength(2);
		// The next turn is whole, and its context holds the capped one.
		expect(next.gbot.limit).toBeUndefined();
		expect(next.gbot.signals).toMatchObject({ tool_calls: 1, unanswered: false });
		expect(JSON.stringify(next.responses_create_params.input)).toContain("dig forever");
	});

	it("ends a turn that asks for more tool calls than it may make, and runs none of that request's", async () => {
		await start({ maxToolCalls: 4 });
		expect(await ask("dig 4")).toMatchObject({ status: "done" });
		expect(dug).toBe(4);
		dug = 0;
		const status = await ask("dig 5 at once");
		expect(status).toMatchObject({
			status: "unanswered",
			reason: "tool_call_limit",
			detail: "the turn asked for more than its 4 tool calls",
		});
		expect(dug).toBe(0);
	});

	it("says why after a restart too", async () => {
		await start({ maxSteps: 2 }, true);
		const id = (gbot as Gbot).router.accept({ channel: "test", id: "m1", text: "dig forever" });
		expect(await (gbot as Gbot).router.wait(id)).toMatchObject({ status: "unanswered", reason: "step_limit" });
		await (gbot as Gbot).close();
		await start({ maxSteps: 2 }, true);
		expect(await (gbot as Gbot).router.wait(id)).toMatchObject({ status: "unanswered", reason: "step_limit" });
	});

	it("counts a helper's run as a turn of its own", async () => {
		await start({ maxSteps: 3 }, false, true);
		const status = await ask("ask a helper");
		// The helper was stopped after its three requests, and the agent went on with what it was told.
		expect(status).toMatchObject({ status: "done", text: "the helper said: scout did not answer: aborted." });
		expect(dug).toBe(2);
		expect(requests()).toBe(5);
	});

	it("does nothing without limits", async () => {
		await start(undefined);
		expect(await ask("dig 6")).toMatchObject({ status: "done", text: "done after 6 dig(s)" });
	});

	it("rejects limits that are not whole numbers", () => {
		expect(() => defineConfig({ agent, limits: { maxSteps: 0 } })).toThrow(
			"`limits.maxSteps` must be a whole number",
		);
		expect(() => defineConfig({ agent, limits: { maxToolCalls: 1.5 } })).toThrow("`limits.maxToolCalls`");
	});
});
