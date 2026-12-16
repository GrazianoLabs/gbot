// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// cdpBrowser against a real headless Chrome. Skipped when no Chrome is found (set GBOT_TEST_CHROME to point at one).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BrowserResult, type CdpBrowser, cdpBrowser, checkUrl, desktopBrowser } from "../src/index.ts";
import { findChrome, launchChrome, type TestChrome } from "./fixtures/chrome.ts";

const executable = findChrome();

const HOME = `<!doctype html><title>Home</title>
<style>body { margin: 0 } .at { position: absolute }</style>
<nav><a href="/two">Second page</a></nav>
<main>
	<h1>Hello</h1>
	<p>Plain words for the text reader.</p>
	<button id="press" class="at" style="left: 100px; top: 200px; width: 120px; height: 40px">Press me</button>
	<label class="at" style="left: 0; top: 300px">Name <input id="name"></label>
	<select id="color" class="at" style="left: 300px; top: 300px"><option>red</option><option>green</option></select>
	<label class="at" style="left: 450px; top: 300px"><input id="agree" type="checkbox"> I agree</label>
	<input id="file" type="file" class="at" style="left: 0; top: 350px">
	<button class="at" style="left: 300px; top: 200px" onclick="window.answer = confirm('Sure?')">Ask</button>
	<button class="at" style="left: 400px; top: 200px" onclick="window.open('/two')">Popup</button>
	<div id="red" class="at" style="left: 600px; top: 100px; width: 50px; height: 50px; background: rgb(255, 0, 0)"></div>
	<iframe class="at" style="left: 700px; top: 300px" srcdoc="<button onclick=&quot;parent.framed = true&quot;>In a frame</button>"></iframe>
	<a href="#end" class="at" style="top: 3000px">The end</a>
</main>
<script>
	window.events = [];
	for (const type of ["mousedown", "mouseup", "click", "dblclick", "contextmenu", "mouseover", "keydown"]) {
		document.addEventListener(type, (event) => {
			const what = type === "keydown" ? event.key + (event.ctrlKey ? "+ctrl" : "") : event.target.id || event.target.tagName;
			window.events.push(type + ":" + what + (type.startsWith("mouse") ? "@" + event.clientX + "," + event.clientY : ""));
		});
	}
	console.log("home loaded", 42);
</script>`;

describe.skipIf(executable === undefined)("cdpBrowser with Chrome", () => {
	let chrome: TestChrome;
	let server: Server;
	let base = "";
	let browser: CdpBrowser;

	beforeAll(async () => {
		server = createServer((request, response) => {
			response.setHeader("content-type", "text/html");
			if (request.url === "/two") response.end("<title>Two</title><h1>Page two</h1>");
			else if (request.url === "/away") {
				response.writeHead(302, { location: `http://localhost:${port()}/two` }).end();
			} else response.end(HOME);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${port()}`;
		chrome = await launchChrome(executable as string);
		browser = cdpBrowser({ endpoint: chrome.endpoint });
	}, 60_000);

	afterAll(async () => {
		browser?.close();
		await chrome?.close();
		server?.close();
	});

	const port = () => (server.address() as { port: number }).port;
	const run = (member: string, input: object = {}): Promise<BrowserResult> =>
		browser.run({ member, input } as never, BACKGROUND_CONTEXT);
	const js = async (text: string) => (await run("javascript_exec", { text })).text;
	const home = async () => {
		await run("navigate", { url: `${base}/` });
		await run("read_page", { filter: "interactive" });
	};

	it("numbers tabs and reports them after navigating", async () => {
		expect((await run("list_tabs")).state).toEqual({
			tabs: [{ tab_id: "tab-1", title: "about:blank", url: "about:blank", active: true }],
		});
		const result = await run("navigate", { url: `${base}/` });
		expect(result.text).toBe(`Navigated to ${base}/.`);
		expect(result.state?.tabs).toEqual([{ tab_id: "tab-1", title: "Home", url: `${base}/`, active: true }]);
	});

	it("reads the page with references, finds elements and clicks them", async () => {
		await home();
		const tree = (await run("read_page", { filter: "interactive" })).text ?? "";
		// References are new each read of a new document, and never reused.
		expect(tree).toContain('link "Second page" [ref_');
		const press = /button "Press me" \[(ref_\d+)\]/.exec(tree)?.[1];
		expect(press).toBeDefined();
		const full = (await run("read_page", {})).text ?? "";
		expect(full).toMatch(/heading "Hello" level=1/);
		expect(full).toContain(`button "Press me" [${press}]`);
		expect((await run("find", { query: "press button" })).text?.split("\n")[0]).toBe(`button "Press me" [${press}]`);

		expect((await run("left_click", { target: { type: "ref", ref: press } })).text).toBe(`Clicked element ${press}.`);
		expect(await js("events.filter((e) => e.startsWith('click')).join()")).toBe("click:press");
		await js("events.length = 0");
		await run("left_click", { target: { type: "coordinate", x: 160, y: 220 } });
		expect(await js("events.filter((e) => !e.startsWith('mouseover')).join()")).toBe(
			"mousedown:press@160,220,mouseup:press@160,220,click:press",
		);
	});

	it("reaches into frames, and scrolls to elements out of view", async () => {
		await home();
		const tree = (await run("read_page", { filter: "all" })).text ?? "";
		const framed = /button "In a frame" \[(ref_\d+)\]/.exec(tree)?.[1];
		const end = /link "The end" \[(ref_\d+)\]/.exec(tree)?.[1];
		expect(framed).toBeDefined();
		expect((await run("read_page", { filter: "interactive" })).text).not.toContain('"The end"');
		expect((await run("find", { query: "end link" })).text?.split("\n")[0]).toBe(
			`link "The end" [${end}] (off screen)`,
		);
		expect((await run("scroll_to", { target: { type: "ref", ref: end } })).text).toBe(`Scrolled ${end} into view.`);
		expect(Number(await js("scrollY"))).toBeGreaterThan(2000);
		expect((await run("read_page", { filter: "interactive" })).text).toContain('"The end"');
		await run("left_click", { target: { type: "ref", ref: framed } });
		expect(await js("window.framed")).toBe("true");
		expect((await run("read_page", { ref: framed })).text).toBe(`button "In a frame" focused [${framed}]`);
	});

	it("double-clicks, right-clicks, hovers and drags", async () => {
		await home();
		await js("events.length = 0");
		await run("double_click", { target: { type: "coordinate", x: 160, y: 220 } });
		expect(await js("events.filter((e) => e.startsWith('dblclick')).join()")).toBe("dblclick:press");
		await run("right_click", { target: { type: "coordinate", x: 160, y: 220 } });
		expect(await js("events.filter((e) => e.startsWith('contextmenu')).join()")).toBe("contextmenu:press");
		await js("events.length = 0");
		await run("hover", { target: { type: "coordinate", x: 620, y: 120 } });
		expect(await js("events.join()")).toBe("mouseover:red@620,120");
		await js("events.length = 0");
		await run("left_click_drag", { from: { x: 610, y: 110 }, target: { x: 650, y: 500 } });
		const events = String(await js("events.filter((e) => !e.startsWith('mouseover')).join()"));
		expect(events.startsWith("mousedown:red@610,110,")).toBe(true);
		expect(events).toContain("mouseup:HTML@650,500");
	});

	it("types, presses chords and fills forms", async () => {
		await home();
		const tree = (await run("read_page", { filter: "interactive" })).text ?? "";
		const ref = (name: string) => new RegExp(`${name}[^\\n]*\\[(ref_\\d+)\\]`).exec(tree)?.[1];
		await run("left_click", { target: { type: "ref", ref: ref('textbox "Name"') } });
		await run("type", { text: "Ada Lovelace" });
		expect(await js("document.getElementById('name').value")).toBe("Ada Lovelace");
		await run("key", { text: "ctrl+a" });
		await run("key", { text: "Backspace" });
		expect(await js("document.getElementById('name').value")).toBe("");
		await run("type", { text: "abc" });
		expect((await run("key", { text: "BackSpace", repeat: 2 })).text).toBe("Pressed BackSpace 2 times.");
		expect(await js("document.getElementById('name').value")).toBe("a");

		expect((await run("form_input", { target: { type: "ref", ref: ref("combobox") }, value: "green" })).text).toMatch(
			/ref_\d+/,
		);
		expect(await js("document.getElementById('color').value")).toBe("green");
		await run("form_input", { target: { type: "ref", ref: ref('checkbox "I agree"') }, value: true });
		expect(await js("document.getElementById('agree').checked")).toBe("true");
		await expect(run("form_input", { target: { type: "ref", ref: ref("combobox") }, value: "blue" })).rejects.toThrow(
			/blue/,
		);
	});

	it("chooses files for a file input", async () => {
		await home();
		const tree = (await run("read_page", { filter: "interactive" })).text ?? "";
		const file = /button[^\n]*value="No file chosen" \[(ref_\d+)\]/.exec(tree)?.[1];
		expect(file).toBeDefined();
		const dir = mkdtempSync(join(tmpdir(), "gbot-upload-"));
		try {
			writeFileSync(join(dir, "notes.txt"), "hello");
			expect(
				(await run("file_upload", { target: { type: "ref", ref: file }, paths: [join(dir, "notes.txt")] })).text,
			).toBe(`Chose 1 file(s) for ${file}.`);
			expect(await js("document.getElementById('file').files[0].name")).toBe("notes.txt");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("scrolls, and zooms into the scrolled viewport", async () => {
		await home();
		const zoom = async (region: number[]) => (await run("zoom", { region })).image ?? "";
		const red = await zoom([600, 100, 650, 150]);
		const size = Buffer.from(red, "base64");
		// A 50 px square zooms 8 times, the most zoom scales.
		expect([size.readUInt32BE(16), size.readUInt32BE(20)]).toEqual([400, 400]);
		expect(await zoom([600, 200, 650, 250])).not.toBe(red);

		expect(
			(await run("scroll", { target: { type: "coordinate", x: 400, y: 400 }, scroll_direction: "down" })).text,
		).toBe("Scrolled down 3 at (400, 400).");
		expect(await js("scrollY")).toBe("300");
		await run("scroll", { target: { type: "coordinate", x: 400, y: 400 }, scroll_direction: "up", scroll_amount: 2 });
		expect(await js("scrollY")).toBe("100");
		// The square is at the top of the viewport now, and zoom sees it there.
		expect(await zoom([600, 0, 650, 50])).toBe(red);
		expect(await zoom([600, 100, 650, 150])).not.toBe(red);
		expect((await run("screenshot")).image).toBeTypeOf("string");
		await expect(run("zoom", { region: [10, 10, 10, 20] })).rejects.toThrow(/empty/);
	});

	it("reports dialogs, console messages, requests and script errors", async () => {
		await home();
		const ask = await run("left_click", { target: { type: "coordinate", x: 310, y: 210 } });
		expect(ask.text).toContain('The page opened a confirm dialog saying "Sure?"; it was dismissed.');
		expect(await js("answer")).toBe("false");
		expect((await run("read_console")).text).toContain("[log] home loaded 42");
		expect((await run("read_console")).text).toBe("No console messages since the last read.");
		expect((await run("read_network")).text).toMatch(new RegExp(`GET ${base}/ -> 200 text/html`));
		await expect(run("javascript_exec", { text: "throw new Error('boom')" })).rejects.toThrow(/boom/);
		expect(await js("const x = 2; x * 21")).toBe("42");
		expect(await js("await Promise.resolve({ a: 1 })")).toBe('{"a":1}');
	});

	it("gets the page's text", async () => {
		await home();
		const text = (await run("get_page_text")).text ?? "";
		expect(text.startsWith(`Home\n${base}/\n\nHello\n\nPlain words for the text reader.`)).toBe(true);
		expect(text).not.toContain("Second page"); // outside <main>
	});

	it("makes references stale when the page changes, and goes back and forward", async () => {
		await home();
		const tree = (await run("read_page", { filter: "interactive" })).text ?? "";
		const link = /link "Second page" \[(ref_\d+)\]/.exec(tree)?.[1];
		await run("left_click", { target: { type: "ref", ref: link } });
		await run("wait", { duration: 0.5 });
		await expect(run("left_click", { target: { type: "ref", ref: link } })).rejects.toThrow(
			`Error: ${link} is stale or not found on the current page.`,
		);
		const back = await run("navigate", { url: "back" });
		expect(back.text).toBe(`Went back to ${base}/.`);
		expect(back.state?.tabs[0]?.title).toBe("Home");
		expect((await run("navigate", { url: "forward" })).text).toBe(`Went forward to ${base}/two.`);
		expect((await run("navigate", { url: "reload" })).text).toBe(`Reloaded ${base}/two.`);
		await expect(run("navigate", { url: "forward" })).rejects.toThrow("there is no page to go forward to");
	});

	it("tracks tabs the page opens and the ones Claude opens, switches and closes", async () => {
		await home();
		const popup = await run("left_click", { target: { type: "coordinate", x: 420, y: 210 } });
		const opened = popup.state?.state_changes?.[0];
		expect(opened?.type).toBe("tab_opened");
		const popupTab = popup.state?.tabs.find((tab) => tab.tab_id === (opened as { tab_id: string }).tab_id);
		expect(popupTab?.url).toBe(`${base}/two`);
		await run("close_tab", { tab_id: popupTab?.tab_id });

		const created = await run("new_tab");
		const newId = (created.state?.state_changes?.[0] as { tab_id: string } | undefined)?.tab_id ?? "";
		expect(created.state?.tabs.find((tab) => tab.active)?.tab_id).toBe(newId);
		await run("navigate", { url: `${base}/two`, tab_id: newId });
		expect((await run("get_page_text", { tab_id: newId })).text).toContain("Page two");
		const switched = await run("switch_tab", { tab_id: "tab-1" });
		expect(switched.state?.tabs.find((tab) => tab.active)?.tab_id).toBe("tab-1");
		const closed = await run("close_tab", { tab_id: newId });
		expect(closed.state?.tabs.map((tab) => tab.tab_id)).toEqual(["tab-1"]);
		await expect(run("switch_tab", { tab_id: newId })).rejects.toThrow(`there is no tab ${newId}`);
	});

	it("keeps tab IDs when it reconnects", async () => {
		await run("new_tab");
		const before = (await run("list_tabs")).state?.tabs.map((tab) => tab.tab_id);
		browser.close();
		const after = (await run("list_tabs")).state?.tabs.map((tab) => tab.tab_id);
		expect(after).toEqual(before);
		await run("close_tab", { tab_id: before?.at(-1) });
	});

	it("connects through Chrome's http://host:port, and through a function", async () => {
		const http = `http://${new URL(chrome.endpoint).host}`;
		for (const endpoint of [http, async () => http]) {
			const other = cdpBrowser({ endpoint });
			try {
				const tabs = await other.run({ member: "list_tabs", input: {} }, BACKGROUND_CONTEXT);
				expect(tabs.state?.tabs.length).toBeGreaterThan(0);
			} finally {
				other.close();
			}
		}
	});

	it("opens the desktop's Chrome through the agent's computer when it isn't running", async () => {
		const free = createServer();
		await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
		const devtools = (free.address() as AddressInfo).port;
		await new Promise((resolve) => free.close(resolve));

		const commands: unknown[] = [];
		let launched: TestChrome | undefined;
		let touched = 0;
		let bootId = "boot-1";
		const env = {
			exec: async (command: unknown) => {
				commands.push(command);
				launched = await launchChrome(executable as string, devtools);
				return { ok: true, value: { exitCode: 0 } };
			},
			readTextFile: async (path: string) => {
				expect(path).toBe("/proc/sys/kernel/random/boot_id");
				touched++;
				return { ok: true, value: `${bootId}\n` };
			},
		} as unknown as ExecutionEnv;
		const desktop = await desktopBrowser({ address: "127.0.0.1", port: devtools })(
			{ env } as never,
			BACKGROUND_CONTEXT,
		);
		try {
			const opened = await desktop.run({ member: "navigate", input: { url: `${base}/two` } }, BACKGROUND_CONTEXT);
			expect(opened.text).toBe(`Navigated to ${base}/two.`);
			await desktop.run({ member: "list_tabs", input: {} }, BACKGROUND_CONTEXT);
			expect(commands).toEqual([["gbot-chrome", "about:blank"]]);
			// Each action counted as activity on the agent's computer, so its VM isn't saved or stopped as idle.
			expect(touched).toBe(2);
			// With the same boot ID, as after a restore, the connection and the references it handed out carry on.
			await desktop.run({ member: "navigate", input: { url: `${base}/` } }, BACKGROUND_CONTEXT);
			const tree = (await desktop.run({ member: "read_page", input: {} }, BACKGROUND_CONTEXT)).text;
			const ref = /link "Second page" \[(ref_\d+)\]/.exec(tree ?? "")?.[1] ?? "";
			expect(ref).not.toBe("");
			const hover = { member: "hover", input: { target: { type: "ref", ref } } } as const;
			await desktop.run(hover, BACKGROUND_CONTEXT);
			// A new boot ID means Chrome started afresh, so the old connection, and its references, are dropped.
			bootId = "boot-2";
			await expect(desktop.run(hover, BACKGROUND_CONTEXT)).rejects.toThrow(/stale or not found/);
			expect(commands).toHaveLength(1);
		} finally {
			(desktop as CdpBrowser).close();
			await launched?.close();
		}

		// A computer without /proc still counts the action as activity.
		const nothing = {
			exec: async () => ({ ok: true, value: { exitCode: 0 } }),
			readTextFile: async () => ({ ok: false, error: new Error("no such file") }),
			fileInfo: async () => ({ ok: true, value: {} }),
		} as unknown as ExecutionEnv;
		const missing = await desktopBrowser({ address: "127.0.0.1", port: devtools, startTimeoutMs: 500 })(
			{ env: nothing } as never,
			BACKGROUND_CONTEXT,
		);
		await expect(missing.run({ member: "list_tabs", input: {} }, BACKGROUND_CONTEXT)).rejects.toThrow(
			/did not answer at http:\/\/127\.0\.0\.1:\d+ within 0\.5 s/,
		);
	});

	it("keeps navigate to the allowed hosts, after redirects too", async () => {
		const fenced = cdpBrowser({ endpoint: chrome.endpoint, allowHosts: ["127.0.0.1"] });
		const go = (url: string) => fenced.run({ member: "navigate", input: { url } }, BACKGROUND_CONTEXT);
		try {
			await go(`${base}/two`);
			await expect(go(`http://localhost:${port()}/two`)).rejects.toThrow(/localhost/);
			await expect(go(`${base}/away`)).rejects.toThrow("the page went to localhost");
			const tabs = await fenced.run({ member: "list_tabs", input: {} }, BACKGROUND_CONTEXT);
			expect(tabs.state?.tabs.find((tab) => tab.active)?.url).toBe("about:blank");
		} finally {
			fenced.close();
		}
	});
});

describe("checkUrl", () => {
	it("defaults to https and allows only http and https", () => {
		expect(checkUrl("example.com/a")).toBe("https://example.com/a");
		expect(checkUrl("localhost:3000/x")).toBe("https://localhost:3000/x");
		expect(checkUrl("http://example.com")).toBe("http://example.com/");
		expect(() => checkUrl("file:///etc/passwd")).toThrow(/only http and https/);
		expect(() => checkUrl("javascript:alert(1)")).toThrow(/only http and https/);
	});

	it("checks the host against the allowlist, with subdomains", () => {
		expect(checkUrl("https://docs.example.com/", ["example.com"])).toBe("https://docs.example.com/");
		expect(() => checkUrl("https://example.com.evil.net/", ["example.com"])).toThrow(/allowlist/);
		expect(() => checkUrl("https://notexample.com/", ["example.com"])).toThrow(/allowlist/);
	});
});
