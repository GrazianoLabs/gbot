// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// `gbot attach` and the live WebSocket frames it reads, against a real server with a scripted model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ActivityItem,
	AttachClient,
	type AttachEvent,
	AttachView,
	activityOf,
	type Gbot,
	type LiveFrame,
	liveFrame,
	resolveConfig,
	startGbot,
} from "../src/index.ts";

const TOKEN = "attach-token-0123456789";

/** How long `slow_task` takes; it ends early when its call is aborted. */
let slowMs = 300;

const slowTask = defineTool({
	name: "slow_task",
	description: "Do something slow.",
	parameters: Type.Object({ label: Type.String() }),
	execute: async ({ label }, _api, context) => {
		await new Promise<void>((done) => {
			const timer = setTimeout(done, slowMs);
			context.abortSignal?.addEventListener("abort", () => {
				clearTimeout(timer);
				done();
			});
		});
		return { output: [{ type: "text", text: `finished ${label}` }] };
	},
});

const agent = defineAgent({
	name: "worker",
	model: { provider: "faux", modelId: "faux-1" },
	tools: [slowTask],
});

/** Calls slow_task, then answers. */
function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses(
		Array.from({ length: 10 }, (_, index) =>
			index % 2 === 0
				? fauxAssistantMessage(fauxToolCall("slow_task", { label: `job ${index / 2 + 1}` }), {
						stopReason: "toolUse",
					})
				: fauxAssistantMessage("All **done**."),
		),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

describe("gbot attach", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let client: AttachClient | undefined;

	afterEach(async () => {
		client?.close();
		client = undefined;
		await gbot?.close();
		gbot = undefined;
		if (dir) await rm(dir, { recursive: true, force: true });
		slowMs = 300;
	});

	async function start(): Promise<{ client: AttachClient; events: AttachEvent[] }> {
		dir = await mkdtemp(join(tmpdir(), "gbot-attach-"));
		gbot = await startGbot(
			resolveConfig({
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				router: { batchMs: 0 },
				memory: false,
				helpers: false,
			}),
			{ models: scripted(), storage: new MemoryStorage() },
		);
		client = new AttachClient({ url: gbot.api.url, token: TOKEN });
		const events: AttachEvent[] = [];
		client.on((event) => events.push(event));
		expect(await client.connect()).toBe("worker");
		return { client, events };
	}

	async function until(events: AttachEvent[], found: (event: AttachEvent) => boolean, ms = 5_000): Promise<void> {
		const deadline = Date.now() + ms;
		while (!events.some(found)) {
			if (Date.now() > deadline) throw new Error(`no such event; got ${JSON.stringify(events.map((e) => e.type))}`);
			await new Promise((done) => setTimeout(done, 20));
		}
	}

	it("follows a turn live: the tool call while it runs, its result, and the answer", async () => {
		const { client, events } = await start();
		const first = events.find((event) => event.type === "live") as LiveFrame;
		expect(first).toMatchObject({ busy: false, tools: [] });

		client.send("Do the slow thing.", "m1");
		await until(events, (event) => event.type === "answer");
		const frames = events.filter((event): event is LiveFrame => event.type === "live");
		expect(frames.some((frame) => frame.busy && frame.tools.some((tool) => tool.name === "slow_task"))).toBe(true);
		await until(events, (event) => event.type === "live" && !event.busy && events.indexOf(event) > 1);

		const activity = events.flatMap((event) => (event.type === "activity" ? event.items : []));
		expect(activity).toContainEqual({ kind: "user", text: "Do the slow thing." });
		expect(activity).toContainEqual(
			expect.objectContaining({ kind: "tool_call", name: "slow_task", args: '{"label":"job 1"}' }),
		);
		expect(activity).toContainEqual(
			expect.objectContaining({ kind: "tool_result", name: "slow_task", text: "finished job 1", isError: false }),
		);
		expect(activity).toContainEqual({ kind: "assistant", text: "All **done**." });

		// The stored transcript has the turn too, for a client that attaches later.
		expect(await client.transcript()).toEqual([
			expect.objectContaining({ role: "user", text: "Do the slow thing." }),
			expect.objectContaining({ role: "assistant", text: "All **done**." }),
		]);
	});

	it("interrupts the running turn", async () => {
		slowMs = 60_000;
		const { client, events } = await start();
		client.send("Do the slow thing.", "m1");
		await until(events, (event) => event.type === "live" && event.tools.some((tool) => tool.status === "running"));
		client.interrupt();
		await until(events, (event) => event.type === "answer");
		expect(events.find((event) => event.type === "answer")).toMatchObject({ status: "unanswered" });
		await until(events, (event) => event.type === "live" && !event.busy && event.failure?.reason === "aborted");
	});

	it("refuses a wrong token", async () => {
		await start();
		const stranger = new AttachClient({ url: (gbot as Gbot).api.url, token: "wrong-token-0123456789" });
		await expect(stranger.connect()).rejects.toThrow("401");
	});

	it("renders events at any width", () => {
		const view = new AttachView("gbot attach · http://127.0.0.1:8080", { activity: true });
		view.history([
			{ entryId: 1, role: "user", text: "Hello there, agent." },
			{ entryId: 2, role: "assistant", text: "Hi! **How** can I help?" },
		]);
		const items: ActivityItem[] = [
			{ kind: "user", text: "Count the files in a very long directory name ".repeat(3) },
			{ kind: "tool_call", id: "c1", name: "bash", args: '{"command":"ls | wc -l"}' },
			{ kind: "tool_result", id: "c1", name: "bash", text: "42", isError: false },
			{
				kind: "tool_result",
				id: "c2",
				name: "bash",
				text: Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n"),
				isError: true,
			},
		];
		view.apply({ type: "activity", items });
		view.apply({
			type: "live",
			busy: true,
			turns: 1,
			text: "There are 42 files, 漢字 and emoji 🎉 too.",
			tools: [{ id: "c3", name: "bash", status: "running", output: "partial output" }],
			compacting: false,
		});
		view.apply({
			type: "approval",
			request: {
				code: "K7Q2",
				agent: "worker",
				tool: "publish",
				args: { text: "Hello world" },
				reason: "You asked for a post.",
				createdAt: new Date().toISOString(),
				expiresAt: new Date().toISOString(),
				status: "pending",
			},
		});
		for (const width of [30, 80, 200]) {
			const lines = view.render(width);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		const text = stripTerminalSequences(view.render(80).join("\n"));
		expect(text).toContain("you › Hello there, agent.");
		expect(text).toContain("── attached ──");
		expect(text).toContain('● bash {"command":"ls | wc -l"}');
		expect(text).toContain("… 3 more lines");
		expect(text).toContain("There are 42 files");
		expect(text).toContain("▶ bash running");
		expect(text).toContain("approval K7Q2 publish");
		expect(text).toContain("y approve · n deny · a always allow publish");
		expect(text).toContain("⏸ waiting for your approval · 1 waiting for you");
		// The request and its keys are the bottom of the screen, right above the editor.
		expect(text.trimEnd().split("\n").at(-1)).toContain("y approve · n deny");
		expect(view.spinning).toBe(false);
	});

	it("hides activity unless asked, and shows it again when turned on", () => {
		const view = new AttachView("gbot attach");
		view.apply({
			type: "activity",
			items: [
				{ kind: "user", text: "Count the files." },
				{ kind: "tool_call", id: "c1", name: "bash", args: '{"command":"ls | wc -l"}' },
				{ kind: "tool_result", id: "c1", name: "bash", text: "42", isError: false },
				{ kind: "summary", text: "Older turns were summarized." },
				{ kind: "assistant", text: "There are 42." },
			],
		});
		view.apply({
			type: "live",
			busy: true,
			turns: 1,
			tools: [{ id: "c2", name: "bash", status: "running", output: "partial output" }],
			compacting: false,
		});
		let text = stripTerminalSequences(view.render(80).join("\n"));
		expect(text).toContain("you › Count the files.");
		expect(text).toContain("There are 42.");
		expect(text).not.toContain("ls | wc -l");
		expect(text).not.toContain("partial output");
		expect(text).not.toContain("summarized");
		view.activity = true;
		text = stripTerminalSequences(view.render(80).join("\n"));
		expect(text).toContain('● bash {"command":"ls | wc -l"}');
		expect(text).toContain("partial output");
		expect(text).toContain("── Older turns were summarized. ──");
		expect(text.indexOf("Count the files.")).toBeLessThan(text.indexOf("ls | wc -l"));
		expect(text.indexOf("ls | wc -l")).toBeLessThan(text.indexOf("There are 42."));
		view.activity = false;
		expect(stripTerminalSequences(view.render(80).join("\n"))).not.toContain("ls | wc -l");
	});

	it("echoes a typed message at once and does not repeat it when the server stores it", () => {
		const view = new AttachView("gbot attach");
		view.echo("First.");
		view.echo("Second.");
		expect(stripTerminalSequences(view.render(80).join("\n"))).toContain("you › Second.");
		// Quick messages stored together, then one from elsewhere.
		view.apply({ type: "activity", items: [{ kind: "user", text: "First.\n\nSecond." }] });
		view.apply({ type: "activity", items: [{ kind: "user", text: "From Telegram." }] });
		const text = stripTerminalSequences(view.render(80).join("\n"));
		expect(text.split("First.")).toHaveLength(2);
		expect(text.split("Second.")).toHaveLength(2);
		expect(text).toContain("you › From Telegram.");
	});

	it("turns a spinner while the agent works, and stops it when idle", () => {
		const view = new AttachView("gbot attach");
		const status = () => stripTerminalSequences(view.render(80).join("\n")).trimEnd().split("\n").at(-1) ?? "";
		expect(view.spinning).toBe(false);
		expect(status()).toContain("● idle");
		view.apply({ type: "live", busy: true, turns: 0, thinking: true, tools: [], compacting: false });
		expect(view.spinning).toBe(true);
		const first = status();
		view.spin();
		expect(status()).not.toBe(first);
		expect(status()).toContain("thinking");
		view.apply({ type: "live", busy: false, turns: 1, tools: [], compacting: false });
		expect(view.spinning).toBe(false);
		expect(status()).toContain("● idle");
	});

	it("shows the first of several requests with its keys, and each decision once", () => {
		const view = new AttachView("gbot attach");
		const request = (code: string, extra: object = {}) => ({
			code,
			agent: "worker",
			tool: "publish",
			args: { text: code },
			reason: "You asked for a post.",
			createdAt: new Date().toISOString(),
			expiresAt: new Date().toISOString(),
			status: "pending" as const,
			...extra,
		});
		view.apply({ type: "approval", request: request("AAAA") });
		view.apply({ type: "approval", request: request("BBBB", { alwaysAsk: true }) });
		let text = stripTerminalSequences(view.render(120).join("\n"));
		expect(view.waiting.map((waiting) => waiting.code)).toEqual(["AAAA", "BBBB"]);
		expect(text).toContain("y approve · n deny · a always allow publish · Y approve all 2");
		expect(text).toContain("approval BBBB (next) publish");
		expect(text).toContain("2 waiting for you");
		// Decided here and announced by the server: shown once.
		const approved = request("AAAA", { status: "approved", decidedBy: "api", always: true });
		view.apply({ type: "approval", request: approved });
		view.apply({ type: "approval", request: approved });
		text = stripTerminalSequences(view.render(120).join("\n"));
		expect(text.split("approval AAAA: approved, publish always allowed")).toHaveLength(2);
		// A tool that asks always is not offered "always allow".
		expect(text).toContain("y approve · n deny");
		expect(text).not.toContain("a always allow");
		// A call that ran without asking is not shown.
		view.apply({ type: "approval", request: request("CCCC", { status: "approved", decidedBy: "always" }) });
		expect(stripTerminalSequences(view.render(120).join("\n"))).not.toContain("CCCC");
	});

	it("turns entries and the live document into frames", () => {
		expect(liveFrame(undefined)).toEqual({ type: "live", busy: false, turns: 0, tools: [], compacting: false });
		expect(
			liveFrame({
				run: { taskId: 1 as never, inputs: [], turns: 2 },
				generation: {
					attempt: 1,
					message: { role: "assistant", content: [{ type: "thinking", thinking: "hm" }] } as never,
				},
			}),
		).toMatchObject({ busy: true, turns: 2, thinking: true });
		expect(
			activityOf({
				id: 5 as never,
				conversationId: 1 as never,
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [
							{ type: "text", text: "Let me look." },
							{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.txt" } },
						],
					} as never,
				],
			}),
		).toEqual([
			{ kind: "assistant", text: "Let me look." },
			{ kind: "tool_call", id: "t1", name: "read", args: '{"path":"a.txt"}' },
		]);
	});
});
