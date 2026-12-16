// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	exportAgentRollouts,
	type Gbot,
	type HelperEvent,
	type HelperSettings,
	resolveConfig,
	startGbot,
	transcript,
} from "../src/index.ts";

const TOKEN = "test-token-0123456789";
const HELPER_MODEL = { provider: "faux", modelId: "faux-helper" };

const lookup = defineTool({
	name: "lookup",
	description: "Look something up.",
	parameters: Type.Object({ q: Type.String() }),
	execute: async ({ q }) => ({ output: [{ type: "text", text: `looked up ${q}` }] }),
});

type Step = (input: { text: string; last: string; tools: string[] }) => AssistantMessage | Promise<AssistantMessage>;

/** One faux provider: the agent on faux-1 and helpers on faux-helper, each answering by a function of the request. */
function scripted(agent: Step, helper: Step) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }, { id: "faux-helper" }] });
	const helperTools: string[][] = [];
	faux.setResponses(
		Array.from({ length: 80 }, () => (context, _options, _state, model) => {
			const messages = context.messages.filter((message) => message.role !== "system");
			const last = messages.at(-1) as { role: string; content: string | { type: string; text?: string }[] };
			const text =
				typeof last.content === "string" ? last.content : last.content.map((part) => part.text ?? "").join("");
			// Tools come and go with system messages.
			const tools = new Set<string>();
			for (const message of context.messages) {
				if (message.role !== "system") continue;
				for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
				for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
			}
			if (model.id === "faux-helper") helperTools.push([...tools]);
			return (model.id === "faux-helper" ? helper : agent)({ text, last: last.role, tools: [...tools] });
		}),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, helperTools };
}

const call = (args: Record<string, string | boolean>) =>
	fauxAssistantMessage(fauxToolCall("helper", args), { stopReason: "toolUse" });
const say = (text: string) => fauxAssistantMessage(text);

describe("helpers", () => {
	let storage: string;
	let gbot: Gbot | undefined;
	let events: HelperEvent[];

	beforeEach(async () => {
		storage = await mkdtemp(join(tmpdir(), "gbot-helpers-"));
		events = [];
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(storage, { recursive: true, force: true });
	});

	async function start(models: ReturnType<typeof createModels>, helpers?: HelperSettings) {
		gbot = await startGbot(
			resolveConfig({
				storage,
				agent: defineAgent({ name: "lead", model: { provider: "faux", modelId: "faux-1" }, tools: [lookup] }),
				http: { listen: "127.0.0.1:0", token: TOKEN },
				router: { batchMs: 0 },
				helpers: {
					...helpers,
					profiles: {
						general: { model: HELPER_MODEL },
						researcher: { model: HELPER_MODEL, description: "Finds facts.", instructions: "Research carefully." },
						...helpers?.profiles,
					},
				},
			}),
			{ models },
		);
		gbot.helpers?.subscribe((event) => events.push(event));
		return gbot;
	}

	async function until(check: () => boolean | Promise<boolean>) {
		for (let i = 0; i < 500 && !(await check()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
	}

	it("starts a helper in the background and reports its answer to the agent", async () => {
		const { models, helperTools } = scripted(
			({ text, last }) => {
				if (text.startsWith("Find the capital")) {
					return call({ action: "start", name: "reader", profile: "researcher", task: "Capital of France?" });
				}
				if (last === "toolResult") return say(`ok: ${text}`);
				return say(`noted: ${text}`);
			},
			() => say("Paris."),
		);
		const server = await start(models);
		const answer = await server.host.ask("Find the capital of France, in the background.");
		expect(answer).toMatchObject({
			status: "done",
			text: "ok: Started reader. Its answer will arrive as a message.",
		});
		await until(() => events.some((event) => event.type === "report"));
		expect(events).toEqual([
			{ type: "started", name: "reader", profile: "researcher" },
			expect.objectContaining({ type: "report", name: "reader", text: "[helper reader finished] Paris." }),
		]);
		const report = events[1] as { submissionId: string };
		expect(await server.host.waitForSubmission(report.submissionId as never)).toMatchObject({
			status: "done",
			text: "noted: [helper reader finished] Paris.",
		});
		// Helpers do not get the helper tool, send_to_user or schedule; they keep the agent's own tools.
		expect(helperTools[0]).toContain("lookup");
		expect(helperTools[0]).not.toContain("helper");
		expect(helperTools[0]).not.toContain("send_to_user");
		expect(helperTools[0]).not.toContain("schedule");

		const list = await server.helpers?.list();
		expect(list).toEqual([
			expect.objectContaining({ name: "reader", profile: "researcher", model: "faux/faux-helper", messages: 1 }),
		]);
		const response = await fetch(`${server.api.url}/v1/helpers/reader`, {
			headers: { authorization: `Bearer ${TOKEN}` },
		});
		const body = (await response.json()) as { name: string; items: { role: string; text: string }[] };
		expect(body.name).toBe("reader");
		expect(body.items).toEqual([
			expect.objectContaining({ role: "user", text: "Capital of France?" }),
			expect.objectContaining({ role: "assistant", text: "Paris." }),
		]);

		// The helper's turn is its own rollout record, linked to the agent's turn that started it.
		const exported = await exportAgentRollouts(server.host.harness, server.host.root, { agent: "lead" });
		const helperTurn = exported.rollouts.find((rollout) => rollout.gbot.trigger === "helper");
		expect(helperTurn?.agent_ref.name).toBe("lead/reader");
		expect(helperTurn?.gbot.helper).toEqual({
			name: "reader",
			profile: "researcher",
			parent_conversation_id: String(server.host.root.id),
			parent_turn_index: 0,
		});
	});

	it("waits for the answer with wait: true, and does not report it again", async () => {
		const { models } = scripted(
			({ text, last }) => {
				if (last === "toolResult") return say(text);
				return call({ action: "start", name: "quick", task: "What is 6 times 7?", wait: true });
			},
			() => say("42"),
		);
		const server = await start(models);
		expect(await server.host.ask("Multiply.")).toMatchObject({ status: "done", text: "[helper quick answered] 42" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(events.filter((event) => event.type === "report")).toEqual([]);
		const items = await transcript(server.host);
		expect(items.filter((item) => item.text.includes("[helper quick finished]"))).toEqual([]);
	});

	it("keeps to the most helpers at once", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { models } = scripted(
			({ text, last }) => {
				if (last === "toolResult") return say(text);
				if (text === "First.") return call({ action: "start", name: "one", task: "Slow work." });
				if (text === "Second.") return call({ action: "start", name: "two", task: "More work." });
				return say("noted");
			},
			async () => {
				await gate;
				return say("done");
			},
		);
		const server = await start(models, { maxRunning: 1 });
		await server.host.ask("First.");
		await until(async () => (await server.helpers?.list())?.[0]?.status === "working");
		expect(await server.host.ask("Second.")).toMatchObject({
			text: "1 helpers are working, the most at once; wait for one or stop one first.",
		});
		release();
	});

	it("stops a helper that uses up its token budget", async () => {
		const { models } = scripted(
			({ text, last }) => {
				if (last === "toolResult") return say(text);
				if (text === "Dig.") return call({ action: "start", name: "digger", task: "Look up everything." });
				return say("noted");
			},
			() => fauxAssistantMessage(fauxToolCall("lookup", { q: "everything" }), { stopReason: "toolUse" }),
		);
		const server = await start(models, { tokenBudget: 5 });
		await server.host.ask("Dig.");
		await until(() => events.some((event) => event.type === "report"));
		expect(events.at(-1)).toMatchObject({
			type: "report",
			name: "digger",
			text: "[helper digger stopped: it used up its token budget]",
		});
	});

	it("checks its settings, and helpers: false turns it off", async () => {
		expect(() =>
			resolveConfig({
				agent: defineAgent({ name: "lead", model: { provider: "faux", modelId: "faux-1" } }),
				helpers: false,
			}),
		).not.toThrow();
		const { models } = scripted(
			() => say("hi"),
			() => say("hi"),
		);
		gbot = await startGbot(
			resolveConfig({
				storage,
				agent: defineAgent({ name: "lead", model: { provider: "faux", modelId: "faux-1" } }),
				http: { listen: "127.0.0.1:0", token: TOKEN },
				helpers: false,
			}),
			{ models },
		);
		expect(gbot.helpers).toBeUndefined();
		await gbot.close();
		gbot = undefined;
		await expect(start(models, { maxRunning: 0 })).rejects.toThrow(
			"helpers.maxRunning must be a whole number above 0",
		);
	});
});
