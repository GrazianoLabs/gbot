// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createServer } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import {
	BROWSER_MEMBERS,
	BROWSER_TOOLSET,
	type BrowserResultDetails,
	COMPUTER_TOOLSET,
	devtoolsEndpoint,
	fakeBrowser,
	parseChord,
	toClientToolsetRequest,
} from "../src/index.ts";

const tool = (name: string, extra: object = {}) => ({
	name,
	description: name,
	input_schema: { type: "object", properties: {}, required: [] },
	...extra,
});

describe("toClientToolsetRequest with the browser toolset", () => {
	const defaults = BROWSER_MEMBERS.filter(
		(member) => !["file_upload", "read_console", "read_network", "javascript_exec"].includes(member),
	);

	it("collapses browser_ tools into the toolset, with configs only where they differ from the defaults", () => {
		const all = toClientToolsetRequest({ tools: defaults.map((member) => tool(`browser_${member}`)), messages: [] });
		expect(all?.tools).toEqual([{ type: BROWSER_TOOLSET }]);

		const some = toClientToolsetRequest({
			tools: [
				tool("bash"),
				...defaults.filter((member) => member !== "navigate").map((member) => tool(`browser_${member}`)),
				tool("browser_read_console", { cache_control: { type: "ephemeral" } }),
			],
			messages: [],
		});
		expect(some?.tools).toEqual([
			tool("bash"),
			{
				type: BROWSER_TOOLSET,
				configs: { navigate: { enabled: false }, read_console: { enabled: true } },
				cache_control: { type: "ephemeral" },
			},
		]);
	});

	it("leaves tools that only look like members alone", () => {
		expect(
			toClientToolsetRequest({ tools: [tool("browser_unknown"), tool("navigate")], messages: [] }),
		).toBeUndefined();
	});

	it("sends both toolsets, with the cache breakpoint on the last", () => {
		const request = toClientToolsetRequest({
			tools: [tool("screenshot"), tool("browser_screenshot", { cache_control: { type: "ephemeral" } })],
			messages: [],
		});
		expect(((request?.tools ?? []) as { type: string }[]).map((entry) => entry.type)).toEqual([
			COMPUTER_TOOLSET,
			BROWSER_TOOLSET,
		]);
		expect(((request?.tools ?? []) as object[])[1]).toHaveProperty("cache_control", { type: "ephemeral" });
		expect(((request?.tools ?? []) as object[])[0]).not.toHaveProperty("cache_control");
	});

	it("names calls by member and adds the browser state to results, but not to errors", () => {
		const state = { tabs: [{ tab_id: "tab-1", title: "A", url: "https://a.test/", active: true as const }] };
		const states = new Map<string, BrowserResultDetails>([
			["t1", { browserState: state }],
			["t2", { browserState: state, stateOnly: true }],
			["t3", { browserState: state }],
		]);
		const request = toClientToolsetRequest(
			{
				tools: [tool("browser_navigate"), tool("screenshot")],
				messages: [
					{
						role: "assistant",
						content: [
							{ type: "tool_use", id: "t1", name: "browser_navigate", input: { url: "a.test" } },
							{ type: "tool_use", id: "t2", name: "browser_list_tabs", input: {} },
							{ type: "tool_use", id: "t3", name: "browser_navigate", input: { url: "b.test" } },
							{ type: "tool_use", id: "t4", name: "screenshot", input: {} },
						],
					},
					{
						role: "user",
						content: [
							{ type: "tool_result", tool_use_id: "t1", content: "Navigated to https://a.test/." },
							{ type: "tool_result", tool_use_id: "t2", content: "* tab-1: A <https://a.test/>" },
							{ type: "tool_result", tool_use_id: "t3", content: "Error: blocked", is_error: true },
							{
								type: "tool_result",
								tool_use_id: "t4",
								content: [{ type: "text", text: "(see attached image)" }],
							},
						],
					},
				],
			},
			states,
		);
		const [assistant, user] = (request?.messages ?? []) as { content: object[] }[];
		expect(assistant?.content).toEqual([
			{ type: "tool_use", id: "t1", name: "navigate", input: { url: "a.test" }, toolset_name: "browser" },
			{ type: "tool_use", id: "t2", name: "list_tabs", input: {}, toolset_name: "browser" },
			{ type: "tool_use", id: "t3", name: "navigate", input: { url: "b.test" }, toolset_name: "browser" },
			{ type: "tool_use", id: "t4", name: "screenshot", input: {}, toolset_name: "computer" },
		]);
		const block = { type: "browser_state", ...state };
		expect(user?.content).toEqual([
			{
				type: "tool_result",
				tool_use_id: "t1",
				toolset_name: "browser",
				content: [{ type: "text", text: "Navigated to https://a.test/." }, block],
			},
			{ type: "tool_result", tool_use_id: "t2", toolset_name: "browser", content: [block] },
			{ type: "tool_result", tool_use_id: "t3", toolset_name: "browser", content: "Error: blocked", is_error: true },
			{
				type: "tool_result",
				tool_use_id: "t4",
				toolset_name: "computer",
				content: [{ type: "text", text: "(see attached image)" }],
			},
		]);
	});
});

describe("fakeBrowser", () => {
	const site = {
		"https://shop.test/": {
			title: "Shop",
			text: "Things for sale.",
			links: { Cart: "/cart" },
			fields: ["Search"],
			buttons: { Go: "/find?q={Search}" },
		},
		"https://shop.test/cart": { title: "Cart", text: "Your cart is empty." },
	};
	const run = (browser: ReturnType<typeof fakeBrowser>, member: string, input: object = {}) =>
		browser.run({ member, input } as never, BACKGROUND_CONTEXT);

	it("lays pages out so references and coordinates both work", async () => {
		const browser = fakeBrowser({ pages: site });
		await run(browser, "navigate", { url: "shop.test" });
		expect((await run(browser, "read_page")).text).toBe(
			'heading "Shop" level=1\nlink "Cart" [ref_1]\ntextbox "Search" [ref_2]\nbutton "Go" [ref_3]\ntext "Things for sale."',
		);
		await run(browser, "left_click", { target: { type: "coordinate", x: 100, y: 110 } }); // the Search field
		await run(browser, "type", { text: "lamp shade" });
		expect(browser.fields()).toEqual({ Search: "lamp shade" });
		await run(browser, "key", { text: "Return" });
		expect((await run(browser, "list_tabs")).state?.tabs[0]?.url).toBe("https://shop.test/find?q=lamp%20shade");
		expect((await run(browser, "get_page_text")).text).toContain("There is no page at");
		await expect(run(browser, "left_click", { target: { type: "ref", ref: "ref_1" } })).rejects.toThrow(
			"Error: ref_1 is stale or not found on the current page.",
		);
		expect((await run(browser, "navigate", { url: "back" })).text).toBe("Went back to https://shop.test/.");
		// A new document gets new references.
		expect((await run(browser, "find", { query: "cart" })).text).toBe('link "Cart" [ref_4]');
		await run(browser, "left_click", { target: { type: "ref", ref: "ref_4" } });
		expect((await run(browser, "get_page_text")).text).toBe("Cart\nhttps://shop.test/cart\n\nYour cart is empty.");
	});

	it("takes screenshots and zooms as PNGs of the viewport's size", async () => {
		const browser = fakeBrowser({ width: 640, height: 400 });
		const size = (image: string | undefined) => {
			const png = Buffer.from(image ?? "", "base64");
			return [png.readUInt32BE(16), png.readUInt32BE(20)];
		};
		expect(size((await run(browser, "screenshot")).image)).toEqual([640, 400]);
		expect(size((await run(browser, "zoom", { region: [0, 0, 100, 50] })).image)).toEqual([100, 50]);
	});

	it("opens, switches and closes tabs", async () => {
		const browser = fakeBrowser();
		const opened = await run(browser, "new_tab");
		expect(opened.state).toEqual({
			tabs: [
				{ tab_id: "tab-1", title: "about:blank", url: "about:blank" },
				{ tab_id: "tab-2", title: "about:blank", url: "about:blank", active: true },
			],
			state_changes: [{ type: "tab_opened", tab_id: "tab-2" }],
		});
		await run(browser, "navigate", { url: "https://example.com/", tab_id: "tab-1" });
		expect((await run(browser, "get_page_text", { tab_id: "tab-1" })).text).toContain("Example Domain");
		expect((await run(browser, "close_tab", { tab_id: "tab-2" })).state?.tabs).toEqual([
			{ tab_id: "tab-1", title: "Example Domain", url: "https://example.com/", active: true },
		]);
		await expect(run(browser, "switch_tab", { tab_id: "tab-2" })).rejects.toThrow("there is no tab tab-2");
	});
});

describe("devtoolsEndpoint", () => {
	it("asks Chrome for its WebSocket URL and keeps the host and port it was given", async () => {
		const server = createServer((request, response) => {
			if (request.url !== "/json/version") return void response.writeHead(404).end();
			response.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc" }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;
		try {
			expect(await devtoolsEndpoint(`http://127.0.0.1:${port}`)).toBe(`ws://127.0.0.1:${port}/devtools/browser/abc`);
			expect(await devtoolsEndpoint("ws://10.0.0.1:1/devtools/browser/x")).toBe(
				"ws://10.0.0.1:1/devtools/browser/x",
			);
		} finally {
			server.close();
		}
		await expect(devtoolsEndpoint("ftp://x")).rejects.toThrow(/ws:\/\/ or http:\/\//);
		await expect(devtoolsEndpoint(`http://127.0.0.1:${port}`, 2000)).rejects.toThrow(/no browser answers/);
	});
});

describe("parseChord", () => {
	it("reads modifiers, keys and the plus key", () => {
		expect(parseChord("ctrl+shift+t")).toMatchObject({ modifiers: ["Control", "Shift"], key: { code: "KeyT" } });
		expect(parseChord("ctrl++")).toMatchObject({ modifiers: ["Control"], key: { key: "+" } });
		expect(parseChord("Page_Down")).toMatchObject({ modifiers: [], key: { key: "PageDown" } });
		expect(parseChord("shift")).toEqual({ modifiers: ["Shift"] });
		expect(() => parseChord("a+b")).toThrow(/one key/);
		expect(() => parseChord("nonsense")).toThrow(/unknown key/);
	});
});
