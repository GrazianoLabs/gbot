// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import {
	BROWSER_NOT_EXECUTED,
	BROWSER_TOOLSET,
	browserUse,
	COMPUTER_TOOLSET,
	computerUse,
	fakeBrowser,
	fakeDesktop,
} from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { describe, expect, it } from "vitest";
import { AgentHost } from "../src/index.ts";
import { fakeMessagesApi } from "./fixtures/messages-api.ts";

type Result = {
	toolName: string;
	isError: boolean;
	content: { type: string; text?: string; mimeType?: string }[];
	details?: unknown;
};

const SITE = {
	"https://docs.example.com/": {
		title: "Example Docs",
		text: "Guides for the example project.",
		links: { Guides: "/guides" },
		fields: ["Search"],
		buttons: { Go: "/search?q={Search}" },
	},
	"https://docs.example.com/search?q=durable": {
		title: "Search: durable",
		text: "1 result: Durable tasks survive restarts.",
	},
};

function setup(extra: { computer?: boolean } = {}) {
	const browser = fakeBrowser({ pages: SITE });
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const agent = defineAgent({
		name: "browser",
		model: { provider: "faux", modelId: "faux-1" },
		extensions: [
			browserUse({ name: `test.browser-use.${Math.random()}`, browser: () => browser }),
			...(extra.computer
				? [computerUse({ name: `test.computer-use.${Math.random()}`, desktop: () => fakeDesktop() })]
				: []),
		],
	});
	const seen: Result[][] = [];
	const results = (context: { messages: readonly { role: string }[] }) => {
		const round: Result[] = [];
		for (const message of [...context.messages].reverse()) {
			if (message.role !== "toolResult") break;
			round.unshift(message as unknown as Result);
		}
		seen.push(round);
	};
	return { browser, faux, models, agent, seen, results };
}

describe("browserUse", () => {
	it("runs a batch in order, with the tab inventory in the results that change it", async () => {
		const { browser, faux, models, agent, seen, results } = setup();
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("browser_navigate", { url: "docs.example.com" }),
					fauxToolCall("browser_find", { query: "search field" }),
					fauxToolCall("browser_form_input", { target: { type: "ref", ref: "ref_2" }, value: "durable" }),
					fauxToolCall("browser_left_click", { target: { type: "ref", ref: "ref_3" } }),
					fauxToolCall("browser_get_page_text", {}),
					fauxToolCall("browser_new_tab", {}),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				results(context);
				return fauxAssistantMessage("Durable tasks survive restarts.");
			},
		]);
		const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models });
		try {
			expect(await host.ask("What do the docs say about durable?")).toMatchObject({
				status: "done",
				text: "Durable tasks survive restarts.",
			});
		} finally {
			await host.close();
		}
		expect(browser.actions).toEqual([
			"navigate docs.example.com",
			"find search field",
			"form_input ref_2 durable",
			"left_click ref_3",
			"get_page_text",
			"new_tab",
		]);
		const round = seen[0] ?? [];
		expect(round.map((result) => [result.toolName, result.isError, result.content[0]?.text])).toEqual([
			["browser_navigate", false, "Navigated to https://docs.example.com/."],
			["browser_find", false, 'textbox "Search" [ref_2]'],
			["browser_form_input", false, "ref_2: Set the value."],
			["browser_left_click", false, "Clicked element ref_3."],
			[
				"browser_get_page_text",
				false,
				"Search: durable\nhttps://docs.example.com/search?q=durable\n\n1 result: Durable tasks survive restarts.",
			],
			[
				"browser_new_tab",
				false,
				"  tab-1: Search: durable <https://docs.example.com/search?q=durable>\n* tab-2: about:blank <about:blank>",
			],
		]);
		// The state travels in details, for the bridge; a tab action's result is the state alone.
		expect(round[0]?.details).toEqual({
			browserState: {
				tabs: [{ tab_id: "tab-1", title: "Example Docs", url: "https://docs.example.com/", active: true }],
			},
		});
		expect(round[1]?.details).toBeUndefined();
		expect(round[5]?.details).toMatchObject({
			stateOnly: true,
			browserState: { state_changes: [{ type: "tab_opened", tab_id: "tab-2" }] },
		});
	});

	it("skips the rest of a batch after a failed action, and runs the next batch", async () => {
		const { browser, faux, models, agent, seen, results } = setup();
		browser.failNext("the page crashed");
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("browser_navigate", { url: "https://docs.example.com/" }),
					fauxToolCall("browser_screenshot", {}),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				results(context);
				return fauxAssistantMessage(fauxToolCall("browser_left_click", { target: { type: "ref", ref: "ref_9" } }), {
					stopReason: "toolUse",
				});
			},
			(context) => {
				results(context);
				return fauxAssistantMessage(fauxToolCall("browser_screenshot", {}), { stopReason: "toolUse" });
			},
			(context) => {
				results(context);
				return fauxAssistantMessage("Done.");
			},
		]);
		const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models });
		try {
			expect(await host.ask("Look.")).toMatchObject({ status: "done", text: "Done." });
		} finally {
			await host.close();
		}
		expect(seen[0]?.map((result) => [result.isError, result.content[0]?.text])).toEqual([
			[true, "Error: the page crashed"],
			[true, BROWSER_NOT_EXECUTED],
		]);
		expect(seen[1]?.map((result) => [result.isError, result.content[0]?.text])).toEqual([
			[true, "Error: ref_9 is stale or not found on the current page."],
		]);
		expect(seen[2]?.[0]?.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(browser.actions).toEqual(["navigate https://docs.example.com/", "left_click ref_9", "screenshot"]);
	});

	it("leaves the optional members off unless enabled", async () => {
		const enabled = defineAgent({
			name: "a",
			model: { provider: "faux", modelId: "faux-1" },
			extensions: [browserUse({ name: "test.optional", browser: () => fakeBrowser(), enable: ["read_console"] })],
		});
		const names = enabled.extensions?.flatMap((extension) =>
			(extension as { tools?: { name: string }[] }).tools?.map((tool) => tool.name),
		);
		expect(names).toContain("browser_read_console");
		expect(names).not.toContain("browser_javascript_exec");
		expect(names).toHaveLength(28);
	});
});

describe("client toolsets through pi-ai's Anthropic adapter", () => {
	it("sends both toolsets, renames browser calls, and returns the browser state", async () => {
		const api = await fakeMessagesApi([
			[
				{ type: "text", text: "Opening the docs." },
				{
					type: "tool_use",
					id: "toolu_1",
					name: "navigate",
					input: { url: "https://docs.example.com/" },
					toolset_name: "browser",
				},
				{ type: "tool_use", id: "toolu_2", name: "new_tab", input: {}, toolset_name: "browser" },
				{ type: "tool_use", id: "toolu_3", name: "screenshot", input: {}, toolset_name: "computer" },
			],
			[{ type: "text", text: "The docs are open." }],
		]);
		const browser = fakeBrowser({ pages: SITE });
		const desktop = fakeDesktop();
		const models = createModels();
		models.setProvider(api.provider());
		const agent = defineAgent({
			name: "both",
			model: { provider: "anthropic", modelId: "claude-opus-5-5" },
			extensions: [
				browserUse({ name: "test.e2e.browser", browser: () => browser }),
				computerUse({ name: "test.e2e.computer", desktop: () => desktop }),
			],
		});
		const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models });
		try {
			expect(await host.ask("Open the docs.")).toMatchObject({ status: "done", text: "The docs are open." });
		} finally {
			await host.close();
			await api.close();
		}
		// pi-ai read `navigate` from the browser toolset as gbot's browser_navigate, so the browser ran it.
		expect(browser.actions).toEqual(["navigate https://docs.example.com/", "new_tab"]);
		expect(desktop.actions).toEqual(["screenshot"]);

		const [first, second] = api.requests as { tools: { type?: string; name?: string }[]; messages: unknown[] }[];
		for (const request of [first, second]) {
			expect(request?.tools.filter((tool) => tool.type !== undefined).map((tool) => tool.type)).toEqual([
				COMPUTER_TOOLSET,
				BROWSER_TOOLSET,
			]);
			expect(request?.tools.some((tool) => tool.name?.startsWith("browser_"))).toBe(false);
		}
		const messages = (second?.messages ?? []) as { role: string; content: Record<string, unknown>[] }[];
		const assistant = messages.find((message) => message.role === "assistant");
		const user = messages.find(
			(message) => Array.isArray(message.content) && message.content[0]?.type === "tool_result",
		);
		expect(assistant?.content.filter((block) => block.type === "tool_use")).toEqual([
			expect.objectContaining({ id: "toolu_1", name: "navigate", toolset_name: "browser" }),
			expect.objectContaining({ id: "toolu_2", name: "new_tab", toolset_name: "browser" }),
			expect.objectContaining({ id: "toolu_3", name: "screenshot", toolset_name: "computer" }),
		]);
		const docs = { tab_id: "tab-1", title: "Example Docs", url: "https://docs.example.com/" };
		expect(user?.content).toEqual([
			{
				type: "tool_result",
				tool_use_id: "toolu_1",
				toolset_name: "browser",
				is_error: false,
				content: [
					{ type: "text", text: "Navigated to https://docs.example.com/." },
					{ type: "browser_state", tabs: [{ ...docs, active: true }] },
				],
			},
			{
				type: "tool_result",
				tool_use_id: "toolu_2",
				toolset_name: "browser",
				is_error: false,
				content: [
					{
						type: "browser_state",
						tabs: [docs, { tab_id: "tab-2", title: "about:blank", url: "about:blank", active: true }],
						state_changes: [{ type: "tab_opened", tab_id: "tab-2" }],
					},
				],
			},
			expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_3", toolset_name: "computer" }),
		]);
	});
});
