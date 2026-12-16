// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { Browser, BrowserCall, BrowserResult, BrowserTarget } from "./browser-use.ts";
import { checkUrl } from "./cdp-browser.ts";
import { encodePng } from "./fake-desktop.ts";
import type { BrowserState } from "./toolset.ts";

/** One page of a fake site. */
export interface FakePage {
	readonly title: string;
	/** The page's visible text, below its title. */
	readonly text?: string;
	/** Links, by their text, to the URL each opens. */
	readonly links?: Readonly<Record<string, string>>;
	/** Text fields, by label. */
	readonly fields?: readonly string[];
	/**
	 * Buttons, by label, to the URL each opens. `{Label}` in the URL is replaced by that field's value, so a search
	 * form is `{ fields: ["Search"], buttons: { Go: "https://example.com/search?q={Search}" } }`.
	 */
	readonly buttons?: Readonly<Record<string, string>>;
}

export interface FakeBrowserOptions {
	/** The site, by URL. Any other URL opens a "Not found" page. Default: one page at https://example.com/. */
	readonly pages?: Readonly<Record<string, FakePage>>;
	/** Viewport width; default 1280. */
	readonly width?: number;
	/** Viewport height; default 800. */
	readonly height?: number;
}

/** A `Browser` with no network, for examples and tests that run offline. */
export interface FakeBrowser extends Browser {
	/** Every action so far, one line each, such as `navigate https://example.com/` or `left_click ref_2`. */
	readonly actions: readonly string[];
	/** The values typed into each field of the active tab's page, by label. */
	fields(): Readonly<Record<string, string>>;
	/** Make the next action fail with this message, as a real browser might. */
	failNext(message: string): void;
}

const EXAMPLE: Readonly<Record<string, FakePage>> = {
	"https://example.com/": {
		title: "Example Domain",
		text: "This domain is for use in documentation examples without needing permission.",
		links: { "Learn more": "https://www.iana.org/help/example-domains" },
	},
};

interface Element {
	readonly kind: "link" | "textbox" | "button";
	readonly name: string;
	readonly target?: string;
	readonly ref: string;
	/** Top edge in the viewport; every element is 30 px tall, at x 20 to 420. */
	readonly top: number;
}

interface FakeTab {
	readonly id: string;
	readonly history: string[];
	at: number;
	elements: Element[];
	values: Record<string, string>;
	focus?: Element;
	nextRef: number;
}

const BLANK: FakePage = { title: "about:blank" };

/**
 * A browser that serves a few fixed pages from memory and records what was done to it. Pages are laid out as a list:
 * the title, then links, fields and buttons 40 px apart from y = 60, so coordinate clicks land too. `read_page`,
 * `find` and `get_page_text` read the page; clicks follow links and buttons; screenshots are real PNGs of grey boxes.
 */
export function fakeBrowser(options: FakeBrowserOptions = {}): FakeBrowser {
	const width = options.width ?? 1280;
	const height = options.height ?? 800;
	const pages = new Map(Object.entries(options.pages ?? EXAMPLE).map(([url, page]) => [new URL(url).href, page]));
	const actions: string[] = [];
	const tabs = new Map<string, FakeTab>();
	let nextTab = 1;
	let active = "";
	let failure: string | undefined;

	const pageAt = (url: string): FakePage =>
		url === "about:blank"
			? BLANK
			: (pages.get(url) ?? { title: "Not found", text: `There is no page at ${url} in this fake browser.` });
	const urlOf = (tab: FakeTab) => tab.history[tab.at] ?? "about:blank";

	function open(): FakeTab {
		const tab: FakeTab = {
			id: `tab-${nextTab++}`,
			history: ["about:blank"],
			at: 0,
			elements: [],
			values: {},
			nextRef: 1,
		};
		tabs.set(tab.id, tab);
		active = tab.id;
		return tab;
	}
	open();

	/** A new document: new elements with new references, never reusing an old one's number. */
	function load(tab: FakeTab) {
		const page = pageAt(urlOf(tab));
		const elements: Element[] = [];
		const add = (kind: Element["kind"], name: string, target?: string) =>
			elements.push({
				kind,
				name,
				...(target === undefined ? {} : { target }),
				ref: `ref_${tab.nextRef++}`,
				top: 60 + elements.length * 40,
			});
		for (const [name, target] of Object.entries(page.links ?? {})) add("link", name, target);
		for (const name of page.fields ?? []) add("textbox", name);
		for (const [name, target] of Object.entries(page.buttons ?? {})) add("button", name, target);
		tab.elements = elements;
		tab.values = {};
		tab.focus = undefined;
	}

	function go(tab: FakeTab, url: string) {
		tab.history.splice(tab.at + 1, Infinity, url);
		tab.at = tab.history.length - 1;
		load(tab);
	}

	function tabFor(id: string | undefined): FakeTab {
		const tab = tabs.get(id ?? active);
		if (tab === undefined) throw new Error(`there is no tab ${id}; list_tabs shows the open tabs`);
		return tab;
	}

	function state(opened?: string): BrowserState {
		const list = [...tabs.values()].map((tab) => ({
			tab_id: tab.id,
			title: pageAt(urlOf(tab)).title,
			url: urlOf(tab),
			...(tab.id === active ? { active: true as const } : {}),
		}));
		return opened === undefined
			? { tabs: list }
			: { tabs: list, state_changes: [{ type: "tab_opened", tab_id: opened }] };
	}

	function element(tab: FakeTab, target: BrowserTarget): Element | undefined {
		if (target.type === "ref") {
			const found = tab.elements.find((candidate) => candidate.ref === target.ref);
			if (found === undefined) throw new Error(`Error: ${target.ref} is stale or not found on the current page.`);
			return found;
		}
		return tab.elements.find(
			(candidate) => target.x >= 20 && target.x < 420 && target.y >= candidate.top && target.y < candidate.top + 30,
		);
	}

	function activate(tab: FakeTab, hit: Element | undefined) {
		tab.focus = hit?.kind === "textbox" ? hit : undefined;
		if (hit?.kind === "link" && hit.target !== undefined) go(tab, new URL(hit.target, urlOf(tab)).href);
		if (hit?.kind === "button" && hit.target !== undefined) {
			const url = hit.target.replace(/\{([^}]+)\}/g, (_, name: string) =>
				encodeURIComponent(tab.values[name] ?? ""),
			);
			go(tab, new URL(url, urlOf(tab)).href);
		}
	}

	function line(kind: string, name: string, ref?: string, extra = "") {
		return `${kind} ${JSON.stringify(name)}${extra}${ref === undefined ? "" : ` [${ref}]`}`;
	}

	function describe(tab: FakeTab, element: Element) {
		const value = tab.values[element.name];
		return line(element.kind, element.name, element.ref, value ? ` value=${JSON.stringify(value)}` : "");
	}

	function screenshot(tab: FakeTab, x0 = 0, y0 = 0, x1 = width, y1 = height): string {
		const boxes = tab.elements;
		return encodePng(x1 - x0, y1 - y0, (px, py) => {
			const x = px + x0;
			const y = py + y0;
			if (y >= 15 && y < 45 && x >= 20 && x < 420) return [40, 40, 40]; // the title
			const box = boxes.find((candidate) => x >= 20 && x < 420 && y >= candidate.top && y < candidate.top + 30);
			if (box === undefined) return [255, 255, 255];
			return box === tab.focus ? [70, 120, 220] : [200, 200, 200];
		}).toString("base64");
	}

	async function run(call: BrowserCall): Promise<BrowserResult> {
		const input = call.input as Record<string, unknown>;
		const shown = Object.entries(input)
			.filter(([name]) => name !== "tab_id")
			.map(([, value]) =>
				typeof value === "object" && value !== null && "ref" in value
					? String(value.ref)
					: typeof value === "object" && value !== null && "x" in value && "y" in value
						? `${value.x},${value.y}`
						: typeof value === "string"
							? value
							: JSON.stringify(value),
			);
		actions.push([call.member, ...shown].join(" "));
		if (failure !== undefined) {
			const message = failure;
			failure = undefined;
			throw new Error(message);
		}

		switch (call.member) {
			case "new_tab": {
				const tab = open();
				return { state: state(tab.id) };
			}
			case "list_tabs":
				return { state: state() };
			case "switch_tab":
				active = tabFor(call.input.tab_id).id;
				return { state: state() };
			case "close_tab": {
				const tab = tabFor(call.input.tab_id);
				tabs.delete(tab.id);
				if (active === tab.id) active = [...tabs.keys()].at(-1) ?? "";
				return { state: state() };
			}
			default:
				break;
		}

		const tab = tabFor((call.input as { tab_id?: string }).tab_id);
		const page = pageAt(urlOf(tab));
		switch (call.member) {
			case "navigate": {
				const before = urlOf(tab);
				const keyword = call.input.url.trim().toLowerCase();
				if (keyword === "back" || keyword === "forward") {
					const at = tab.at + (keyword === "back" ? -1 : 1);
					if (at < 0 || at >= tab.history.length) throw new Error(`there is no page to go ${keyword} to`);
					tab.at = at;
					load(tab);
				} else if (keyword === "reload") {
					load(tab);
				} else {
					go(tab, checkUrl(call.input.url));
				}
				const verb =
					keyword === "back"
						? "Went back to"
						: keyword === "forward"
							? "Went forward to"
							: keyword === "reload"
								? "Reloaded"
								: "Navigated to";
				const text = `${verb} ${urlOf(tab)}.`;
				return urlOf(tab) === before ? { text } : { text, state: state() };
			}
			case "screenshot":
				return { image: screenshot(tab) };
			case "zoom": {
				const [x0, y0, x1, y1] = call.input.region;
				if (x1 <= x0 || y1 <= y0) throw new Error(`zoom region ${JSON.stringify(call.input.region)} is empty`);
				return { image: screenshot(tab, x0, y0, x1, y1) };
			}
			case "left_click":
			case "double_click":
			case "triple_click": {
				const hit = element(tab, call.input.target);
				activate(tab, hit);
				const what = call.input.target.type === "ref" ? `element ${call.input.target.ref}` : "the point";
				const verb = { left_click: "Clicked", double_click: "Double-clicked", triple_click: "Triple-clicked" }[
					call.member
				];
				return { text: `${verb} ${what}.` };
			}
			case "right_click":
			case "middle_click":
			case "hover":
				element(tab, call.input.target);
				return { text: "Done." };
			case "scroll_to":
				element(tab, call.input.target);
				return { text: `Scrolled ${call.input.target.ref} into view.` };
			case "type": {
				if (tab.focus === undefined) return { text: "Typed the text; nothing on the page has the focus." };
				tab.values[tab.focus.name] = (tab.values[tab.focus.name] ?? "") + call.input.text;
				return { text: "Typed the text." };
			}
			case "key": {
				const keys = call.input.text.trim();
				if (/^(enter|return)$/i.test(keys) && tab.focus !== undefined) {
					activate(
						tab,
						tab.elements.find((candidate) => candidate.kind === "button"),
					);
				}
				return { text: `Pressed ${keys}.` };
			}
			case "read_page": {
				const lines = [
					...(call.input.filter === "interactive" ? [] : [line("heading", page.title, undefined, " level=1")]),
					...tab.elements.map((candidate) => describe(tab, candidate)),
					...(call.input.filter === "interactive" || !page.text ? [] : [`text ${JSON.stringify(page.text)}`]),
				];
				return { text: lines.join("\n") || "The page shows no elements." };
			}
			case "find": {
				const words = call.input.query.toLowerCase().split(/\W+/).filter(Boolean);
				const found = tab.elements.filter((candidate) =>
					words.some(
						(word) =>
							candidate.name.toLowerCase().includes(word) ||
							candidate.kind.includes(word) ||
							(word === "field" && candidate.kind === "textbox"),
					),
				);
				return {
					text:
						found.length > 0
							? found.map((candidate) => describe(tab, candidate)).join("\n")
							: `No elements match ${JSON.stringify(call.input.query)}.`,
				};
			}
			case "get_page_text":
				return { text: `${page.title}\n${urlOf(tab)}\n\n${page.text ?? "(the page has no visible text)"}` };
			case "form_input": {
				const hit = element(tab, call.input.target);
				if (hit?.kind !== "textbox") throw new Error(`${call.input.target.ref} is not a form field`);
				tab.values[hit.name] = String(call.input.value);
				return { text: `${hit.ref}: Set the value.` };
			}
			case "javascript_exec":
				return { text: "undefined" };
			case "read_console":
				return { text: "No console messages since the last read." };
			case "read_network":
				return { text: "No network requests since the last read." };
			default:
				return { text: "Done." };
		}
	}

	return {
		actions,
		fields: () => ({ ...(tabs.get(active)?.values ?? {}) }),
		failNext: (message) => {
			failure = message;
		},
		run,
	};
}
