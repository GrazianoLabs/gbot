// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	Compaction,
	type Gbot,
	type GbotConfig,
	outputId,
	resolveConfig,
	startGbot,
	transcriptText,
} from "../src/index.ts";

const API_TOKEN = "api-token-0123456789";

type Message = { role: string; content?: unknown };
type Context = { systemPrompt?: string; messages: readonly Message[] };

function textOf(message: Message | undefined): string {
	if (message === undefined) return "";
	if (typeof message.content === "string") return message.content;
	return Array.isArray(message.content)
		? message.content.map((block: { text?: string }) => block.text ?? "").join("")
		: "";
}

const isSummary = (context: Context) =>
	context.messages.some((message) => message.role === "system" && textOf(message).startsWith("You summarize"));

/** A long log: 400 numbered lines, one of which says where the error is. */
const LOG = Array.from({ length: 400 }, (_, index) =>
	index === 316 ? "line 317: ERROR disk full on /var" : `line ${index + 1}: ok ${"x".repeat(40)}`,
).join("\n");

const Dump = defineExtension({
	name: "test.dump",
	tools: [
		defineTool({
			name: "read_log",
			description: "Read the log.",
			parameters: Type.Object({}),
			execute: async () => ({ output: [{ type: "text" as const, text: LOG }] }),
		}),
	],
});

const agent = defineAgent({
	name: "compactor",
	model: { provider: "faux", modelId: "faux-1" },
	extensions: [Dump],
});

describe("compaction", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-compaction-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(models: ReturnType<typeof createModels>, extra: Partial<GbotConfig> = {}) {
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: "127.0.0.1:0", token: API_TOKEN },
					router: { batchMs: 0 },
					...extra,
				},
				dir,
				join(dir, "gbot.config.ts"),
			),
			{ models, storage: new MemoryStorage() },
		);
		return gbot;
	}
	const ask = async (text: string) => {
		const id = gbot!.router.accept({ channel: "http", text });
		return ((await gbot!.router.wait(id)) as { text: string }).text;
	};

	it("offloads long tool output to a file and lets the agent read it back", async () => {
		const seen: string[] = [];
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			() => fauxAssistantMessage(fauxToolCall("read_log", {}), { stopReason: "toolUse" }),
			(context: Context) => {
				const result = textOf(context.messages.findLast((message) => message.role === "toolResult"));
				seen.push(result);
				const id = /saved as (o[0-9a-f]{12})/.exec(result)?.[1] ?? "";
				return fauxAssistantMessage(fauxToolCall("output_read", { id, grep: "error" }), { stopReason: "toolUse" });
			},
			(context: Context) => {
				const result = textOf(context.messages.findLast((message) => message.role === "toolResult"));
				seen.push(result);
				return fauxAssistantMessage(
					fauxToolCall("output_read", { id: /o[0-9a-f]{12}/.exec(seen[0] as string)?.[0] ?? "", from_line: 399 }),
					{
						stopReason: "toolUse",
					},
				);
			},
			(context: Context) => fauxAssistantMessage(textOf(context.messages.findLast((m) => m.role === "toolResult"))),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		await start(models);
		const last = await ask("What went wrong?");

		const preview = seen[0] as string;
		expect(Buffer.byteLength(preview)).toBeLessThan(3000);
		expect(preview).toContain("line 1: ok");
		expect(preview).toContain("line 400: ok");
		expect(preview).not.toContain("ERROR");
		expect(preview).toMatch(/This output was \d+ bytes, 400 lines/);
		expect(seen[1]).toBe("317: line 317: ERROR disk full on /var\n[400 lines in all.]");
		expect(last).toBe(`399: ${LOG.split("\n")[398]}\n400: ${LOG.split("\n")[399]}\n[400 lines in all.]`);
		const id = /o[0-9a-f]{12}/.exec(preview)?.[0] as string;
		expect(await readFile(join(dir, "outputs", "compactor", `${id}.txt`), "utf8")).toBe(LOG);
	});

	it("summarizes older turns with the summary model at the threshold and keeps the last turns word for word", async () => {
		const summaries: string[] = [];
		const prompts: Context[] = [];
		const faux = fauxProvider({
			provider: "faux",
			models: [
				{ id: "faux-1", contextWindow: 4500 },
				{ id: "faux-summary", contextWindow: 100_000 },
			],
		});
		const respond = (context: Context) => {
			if (isSummary(context)) {
				const source = textOf(context.messages.at(-1));
				summaries.push(source);
				return fauxAssistantMessage(`## Goals\nThe user counts fruit. (summary ${summaries.length})`);
			}
			prompts.push(context);
			return fauxAssistantMessage(
				`Noted: ${textOf(context.messages.findLast((m) => m.role === "user")).slice(0, 20)}`,
			);
		};
		faux.setResponses(Array.from({ length: 60 }, () => respond));
		const models = createModels();
		models.setProvider(faux.provider);
		const logs: string[] = [];
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: "127.0.0.1:0", token: API_TOKEN },
					router: { batchMs: 0 },
					// The thresholds below are tuned to this prompt, with some room for the built-in tools to grow; the
					// helper tool's description would move them.
					helpers: false,
					compaction: {
						at: 0.5,
						keepTurns: 3,
						reserveTokens: 500,
						model: { provider: "faux", modelId: "faux-summary" },
					},
				},
				dir,
				join(dir, "gbot.config.ts"),
			),
			{ models, storage: new MemoryStorage(), onLog: (line) => logs.push(line) },
		);
		for (let turn = 1; turn <= 14; turn++) {
			await ask(`Turn ${turn}: I have ${turn} apples. ${"Some filler about fruit. ".repeat(40)}`);
			await gbot.host.root.waitForIdle(BACKGROUND_CONTEXT).catch(() => undefined);
		}
		expect(summaries.length).toBeGreaterThan(0);
		// The summarizer read the older turns as a transcript.
		expect(summaries[0]).toContain("[User]: Turn 1: I have 1 apples.");
		const last = prompts.at(-1) as Context;
		const seen = last.messages.map(textOf).join("\n");
		expect(seen).toContain("The user counts fruit.");
		expect(seen).toContain("## Latest turns, word for word\n\nUser: Turn ");
		expect(seen).not.toContain("Turn 1: I have 1 apples.");
		// The last three turns are there, as entries or carried word for word in the summary.
		for (const turn of [12, 13, 14]) expect(seen).toContain(`Turn ${turn}: I have ${turn} apples.`);
		expect(logs.some((line) => line.includes("compaction: summarized") && line.includes("faux-summary"))).toBe(true);
		// Full history stays in storage.
		const entries = await gbot.host.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT);
		expect(JSON.stringify(entries.items)).toContain("Turn 1: I have 1 apples.");
	});

	it("is off with compaction: false, and checks its settings", async () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			() => fauxAssistantMessage(fauxToolCall("read_log", {}), { stopReason: "toolUse" }),
			(context: Context) =>
				fauxAssistantMessage(
					String(Buffer.byteLength(textOf(context.messages.findLast((m) => m.role === "toolResult")))),
				),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		await start(models, { compaction: false });
		expect(gbot!.compaction).toBeUndefined();
		expect(await ask("Read it")).toBe(String(Buffer.byteLength(LOG)));
		expect(() => resolveConfig({ agent, compaction: { at: 1.5 } })).toThrow(/compaction.at/);
		expect(() => resolveConfig({ agent, compaction: { keepTurns: -1 } })).toThrow(/keepTurns/);
	});

	it("sets pi-durable's thresholds from the model's window", () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "big", contextWindow: 200_000 }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const settings = new Compaction({ outputs: dir }).settings({ provider: "faux", modelId: "big" }, models);
		// Background compaction starts at 70%: 200000 - 16384 - 43616 = 140000.
		expect(settings).toMatchObject({ reserveTokens: 16384, backgroundTokens: 43_616, keepRecentTokens: 20_000 });
		expect(settings.modelOverrides?.["faux/big"]).toMatchObject({ backgroundTokens: 43_616 });
		expect(new Compaction({ outputs: dir }).settings({ provider: "faux", modelId: "nope" }, models)).toEqual({
			reserveTokens: 16384,
		});
		expect(outputId("task-1")).toMatch(/^o[0-9a-f]{12}$/);
		expect(
			transcriptText([
				{ role: "user", content: "hi", timestamp: 0 },
				{
					role: "toolResult",
					toolCallId: "c",
					toolName: "bash",
					content: [{ type: "text", text: "y".repeat(3000) }],
					isError: false,
					timestamp: 0,
				},
			] as never),
		).toMatch(/^\[User\]: hi\n\n\[Result of bash\]: y{2000}… \[1000 more characters\]$/);
	});
});
