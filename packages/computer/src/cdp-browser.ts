// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { Browser, BrowserCall, BrowserInputs, BrowserResult, BrowserTarget } from "./browser-use.ts";
import { CdpConnection, CdpError, devtoolsEndpoint } from "./cdp.ts";
import { type KeyDefinition, keyDefinition, type Modifier, modifierBits, parseChord, parseModifiers } from "./keys.ts";
import type { BrowserState, BrowserTab } from "./toolset.ts";

export interface CdpBrowserOptions {
	/**
	 * Where the browser's DevTools are: `http://host:port` (Chrome's `--remote-debugging-port`), or the WebSocket URL
	 * itself (`webSocketDebuggerUrl`). Or a function that finds it, and may start the browser first; it is called again
	 * whenever the connection has dropped.
	 */
	readonly endpoint: string | ((context: Context) => Promise<string>);
	/**
	 * Hosts `navigate` may open, each with its subdomains, such as `["example.com"]`. Checked again after redirects.
	 * Default: any host. Links the page follows by itself are not checked; restrict the network for that.
	 */
	readonly allowHosts?: readonly string[];
	/** How long `navigate` waits for the page to load; default 15 s. It returns anyway, saying the page still loads. */
	readonly loadTimeoutMs?: number;
}

/** A `Browser` that works Chrome through the DevTools Protocol. */
export interface CdpBrowser extends Browser {
	/** Disconnect from the browser, leaving it running. */
	close(): void;
}

/** Most text a page read returns; the API asks for at most 50,000 characters from `read_page`. */
const READ_LIMIT = 50_000;
const TEXT_LIMIT = 100_000;
const DEFAULT_DEPTH = 15;
const WHEEL_NOTCH = 100;
const BUTTON_BITS = { left: 1, right: 2, middle: 4 } as const;
type Button = keyof typeof BUTTON_BITS;

interface Tab {
	readonly id: string;
	readonly targetId: string;
	title: string;
	url: string;
	session?: Promise<string>;
	sessionId?: string;
	world?: Promise<number>;
	/** Element references this tab handed out, both ways. Numbers are never reused, so an old one fails as stale. */
	readonly refs: Map<string, number>;
	readonly refOf: Map<number, string>;
	nextRef: number;
	console: string[];
	network: Map<string, NetworkRequest>;
	/** Dialogs the page opened since the last result, to tell Claude about. */
	notes: string[];
	leftDown: boolean;
}

interface NetworkRequest {
	readonly method: string;
	readonly url: string;
	readonly start: number;
	status?: number;
	mimeType?: string;
	end?: number;
	error?: string;
}

interface Connection {
	readonly cdp: CdpConnection;
	readonly tabs: Map<string, Tab>;
	readonly byTarget: Map<string, Tab>;
	readonly bySession: Map<string, Tab>;
	active?: string;
	front?: string;
	opened?: string[];
}

interface AxValue {
	readonly value?: unknown;
}

interface AxNode {
	readonly nodeId: string;
	readonly ignored: boolean;
	readonly role?: AxValue;
	readonly name?: AxValue;
	readonly value?: AxValue;
	readonly description?: AxValue;
	readonly properties?: readonly { readonly name: string; readonly value: AxValue }[];
	readonly childIds?: readonly string[];
	readonly parentId?: string;
	readonly backendDOMNodeId?: number;
}

interface TargetInfo {
	readonly targetId: string;
	readonly type: string;
	readonly title: string;
	readonly url: string;
}

const INTERACTIVE_ROLES = new Set([
	"button",
	"link",
	"textbox",
	"searchbox",
	"checkbox",
	"radio",
	"combobox",
	"listbox",
	"option",
	"menuitem",
	"menuitemcheckbox",
	"menuitemradio",
	"tab",
	"switch",
	"slider",
	"spinbutton",
	"treeitem",
	"textarea",
]);
// Roles worth a line even without a name: they give the page its shape.
const STRUCTURE_ROLES = new Set([
	"heading",
	"list",
	"listitem",
	"table",
	"row",
	"cell",
	"columnheader",
	"rowheader",
	"navigation",
	"main",
	"banner",
	"contentinfo",
	"form",
	"region",
	"dialog",
	"alertdialog",
	"alert",
	"img",
	"image",
	"figure",
	"article",
	"complementary",
	"search",
	"tablist",
	"tabpanel",
	"menu",
	"menubar",
	"toolbar",
	"tree",
	"grid",
	"paragraph",
]);
const SKIPPED_ROLES = new Set(["generic", "none", "presentation", "InlineTextBox", "LineBreak", "RootWebArea"]);
const TAB_MEMBERS = new Set(["new_tab", "list_tabs", "switch_tab", "close_tab"]);

/**
 * Work Chrome through the DevTools Protocol, for the browser use tools. Tab IDs (`tab-1`, `tab-2`…) and element
 * references (`ref_1`…) live in this object, so keep one per browser. It works the tab itself, not the window: inputs
 * go to the page, and screenshots are of the viewport.
 */
export function cdpBrowser(options: CdpBrowserOptions): CdpBrowser {
	const loadTimeoutMs = options.loadTimeoutMs ?? 15_000;
	let connection: Promise<Connection> | undefined;
	let nextTab = 1;
	// Tab IDs outlive a connection, so a tab keeps its ID when gbot reconnects.
	const tabIds = new Map<string, string>();

	async function connect(context: Context): Promise<Connection> {
		if (connection !== undefined) {
			const current = await connection.catch(() => undefined);
			if (current !== undefined && !current.cdp.closed) return current;
		}
		connection = open(context);
		return await connection;
	}

	async function open(context: Context): Promise<Connection> {
		const given = typeof options.endpoint === "string" ? options.endpoint : await options.endpoint(context);
		const cdp = await CdpConnection.open(await devtoolsEndpoint(given));
		const state: Connection = { cdp, tabs: new Map(), byTarget: new Map(), bySession: new Map() };

		const track = (info: TargetInfo): Tab | undefined => {
			if (info.type !== "page" || info.url.startsWith("devtools://")) return undefined;
			const known = state.byTarget.get(info.targetId);
			if (known !== undefined) {
				known.title = info.title;
				known.url = info.url;
				return known;
			}
			let id = tabIds.get(info.targetId);
			if (id === undefined) {
				id = `tab-${nextTab++}`;
				tabIds.set(info.targetId, id);
			}
			const tab: Tab = {
				id,
				targetId: info.targetId,
				title: info.title,
				url: info.url,
				refs: new Map(),
				refOf: new Map(),
				nextRef: 1,
				console: [],
				network: new Map(),
				notes: [],
				leftDown: false,
			};
			state.tabs.set(tab.id, tab);
			state.byTarget.set(info.targetId, tab);
			state.opened?.push(tab.id);
			return tab;
		};
		const forget = (targetId: string) => {
			const tab = state.byTarget.get(targetId);
			if (tab === undefined) return;
			tabIds.delete(targetId);
			state.byTarget.delete(targetId);
			state.tabs.delete(tab.id);
			if (tab.sessionId !== undefined) state.bySession.delete(tab.sessionId);
			if (state.active === tab.id) state.active = [...state.tabs.keys()].at(-1);
			if (state.front === tab.id) state.front = undefined;
		};
		const tabOf = (sessionId: string | undefined) =>
			sessionId === undefined ? undefined : state.bySession.get(sessionId);

		cdp.on("Target.targetCreated", (params) => track(params.targetInfo as TargetInfo));
		cdp.on("Target.targetInfoChanged", (params) => {
			const info = params.targetInfo as TargetInfo;
			if (state.byTarget.has(info.targetId)) track(info);
		});
		cdp.on("Target.targetDestroyed", (params) => forget(String(params.targetId)));
		cdp.on("Target.detachedFromTarget", (params) => {
			const tab = state.bySession.get(String(params.sessionId));
			if (tab === undefined) return;
			state.bySession.delete(String(params.sessionId));
			tab.session = undefined;
			tab.sessionId = undefined;
			tab.world = undefined;
		});
		cdp.on("Page.frameNavigated", (params, sessionId) => {
			const tab = tabOf(sessionId);
			const frame = params.frame as { parentId?: string };
			if (tab === undefined || frame.parentId !== undefined) return;
			// A new document: references to the old one's elements are stale from now on.
			tab.refs.clear();
			tab.refOf.clear();
			tab.world = undefined;
		});
		cdp.on("Page.javascriptDialogOpening", (params, sessionId) => {
			const type = String(params.type);
			const accept = type === "alert" || type === "beforeunload";
			const tab = tabOf(sessionId);
			tab?.notes.push(
				`The page opened ${type === "alert" ? "an" : "a"} ${type} dialog saying ${JSON.stringify(params.message)}; ` +
					`it was ${accept ? "accepted" : "dismissed"}.`,
			);
			void cdp.send("Page.handleJavaScriptDialog", { accept }, sessionId).catch(() => {});
		});
		cdp.on("Runtime.consoleAPICalled", (params, sessionId) => {
			const args = (params.args as { value?: unknown; description?: string; type: string }[]) ?? [];
			const text = args
				.map((arg) =>
					typeof arg.value === "string" ? arg.value : (arg.description ?? String(arg.value ?? arg.type)),
				)
				.join(" ");
			log(
				tabOf(sessionId),
				`[${params.type === "warning" ? "warning" : params.type === "error" ? "error" : "log"}] ${text}`,
			);
		});
		cdp.on("Runtime.exceptionThrown", (params, sessionId) => {
			const details = params.exceptionDetails as { text: string; exception?: { description?: string } };
			log(tabOf(sessionId), `[error] ${details.exception?.description ?? details.text}`);
		});
		cdp.on("Log.entryAdded", (params, sessionId) => {
			const entry = params.entry as { level: string; text: string; url?: string };
			log(tabOf(sessionId), `[${entry.level}] ${entry.text}${entry.url ? ` (${entry.url})` : ""}`);
		});
		cdp.on("Network.requestWillBeSent", (params, sessionId) => {
			const tab = tabOf(sessionId);
			const request = params.request as { method: string; url: string };
			if (tab === undefined || request.url.startsWith("data:")) return;
			tab.network.set(String(params.requestId), {
				method: request.method,
				url: request.url,
				start: Number(params.timestamp),
			});
			if (tab.network.size > 500) tab.network.delete(tab.network.keys().next().value as string);
		});
		cdp.on("Network.responseReceived", (params, sessionId) => {
			const request = tabOf(sessionId)?.network.get(String(params.requestId));
			const response = params.response as { status: number; mimeType: string };
			if (request === undefined) return;
			request.status = response.status;
			request.mimeType = response.mimeType;
		});
		cdp.on("Network.loadingFinished", (params, sessionId) => {
			const request = tabOf(sessionId)?.network.get(String(params.requestId));
			if (request !== undefined) request.end = Number(params.timestamp);
		});
		cdp.on("Network.loadingFailed", (params, sessionId) => {
			const request = tabOf(sessionId)?.network.get(String(params.requestId));
			if (request === undefined) return;
			request.end = Number(params.timestamp);
			request.error = String(params.errorText);
		});

		await cdp.send("Target.setDiscoverTargets", { discover: true });
		const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
		for (const info of targetInfos) track(info);
		state.active = [...state.tabs.keys()][0];
		return state;
	}

	function log(tab: Tab | undefined, line: string) {
		if (tab === undefined) return;
		tab.console.push(line);
		if (tab.console.length > 1000) tab.console.shift();
	}

	async function session(state: Connection, tab: Tab): Promise<string> {
		tab.session ??= (async () => {
			const { sessionId } = await state.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
				targetId: tab.targetId,
				flatten: true,
			});
			tab.sessionId = sessionId;
			state.bySession.set(sessionId, tab);
			await Promise.all(
				["Page.enable", "Runtime.enable", "Log.enable", "Network.enable", "DOM.enable", "Accessibility.enable"].map(
					(method) => state.cdp.send(method, {}, sessionId),
				),
			);
			return sessionId;
		})();
		try {
			return await tab.session;
		} catch (cause) {
			tab.session = undefined;
			throw cause;
		}
	}

	async function tabFor(state: Connection, tabId: string | undefined): Promise<Tab> {
		if (tabId !== undefined) {
			const tab = state.tabs.get(tabId);
			if (tab === undefined) throw new Error(`there is no tab ${tabId}; list_tabs shows the open tabs`);
			return tab;
		}
		const active = state.active === undefined ? undefined : state.tabs.get(state.active);
		if (active !== undefined) return active;
		const created = await newTab(state);
		state.active = created.id;
		return created;
	}

	async function newTab(state: Connection): Promise<Tab> {
		const { targetId } = await state.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
		const tab =
			state.byTarget.get(targetId) ??
			(await (async () => {
				for (let i = 0; i < 50 && !state.byTarget.has(targetId); i++) await sleep(20);
				return state.byTarget.get(targetId);
			})());
		if (tab === undefined) throw new Error("the browser did not report the new tab");
		state.front = tab.id;
		return tab;
	}

	/** Make the tab the visible one, which screenshots and input need in a browser with a window. */
	async function front(state: Connection, tab: Tab, sessionId: string) {
		if (state.front === tab.id) return;
		await state.cdp.send("Page.bringToFront", {}, sessionId);
		state.front = tab.id;
	}

	async function snapshot(state: Connection, tabs: readonly string[] = []): Promise<BrowserState> {
		const { targetInfos } = await state.cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
		for (const info of targetInfos) {
			const tab = state.byTarget.get(info.targetId);
			if (tab !== undefined) {
				tab.title = info.title;
				tab.url = info.url;
			}
		}
		if (state.active === undefined || !state.tabs.has(state.active)) state.active = [...state.tabs.keys()].at(-1);
		const list: BrowserTab[] = [...state.tabs.values()]
			.sort((a, b) => Number(a.id.slice(4)) - Number(b.id.slice(4)))
			.map((tab) => ({
				tab_id: tab.id,
				// A tab that has not committed its first page, such as a new about:blank one, has no title yet for a
				// moment; Chrome's tab strip shows its URL then, and so does the tab list.
				title: tab.title || tab.url,
				url: tab.url,
				...(tab.id === state.active ? { active: true } : {}),
			}));
		const opened = tabs.filter((id) => state.tabs.has(id));
		return opened.length > 0
			? { tabs: list, state_changes: opened.map((id) => ({ type: "tab_opened", tab_id: id }) as const) }
			: { tabs: list };
	}

	return {
		close: () => {
			void connection?.then((state) => state.cdp.close()).catch(() => {});
			connection = undefined;
		},
		run: async (call, context) => {
			const state = await connect(context);
			const opened: string[] = [];
			state.opened = opened;
			try {
				const result = await dispatch(state, call, context);
				// A tab the page just opened has no URL until it starts loading; give it a moment to get one.
				for (let i = 0; i < 20 && opened.some((id) => state.tabs.get(id)?.url === ""); i++) {
					await sleep(50, undefined, { signal: context.abortSignal });
				}
				const tab = "tab_id" in call.input && call.input.tab_id ? state.tabs.get(call.input.tab_id) : undefined;
				const notes = (tab ?? (state.active ? state.tabs.get(state.active) : undefined))?.notes.splice(0) ?? [];
				const text = notes.length > 0 ? [result.text, ...notes].filter(Boolean).join("\n") : result.text;
				const withState = result.withState === true || opened.some((id) => state.tabs.has(id));
				return {
					...(text === undefined ? {} : { text }),
					...(result.image === undefined ? {} : { image: result.image }),
					...(withState ? { state: await snapshot(state, opened) } : {}),
				};
			} finally {
				state.opened = undefined;
			}
		},
	};

	async function dispatch(
		state: Connection,
		call: BrowserCall,
		context: Context,
	): Promise<Omit<BrowserResult, "state"> & { withState?: boolean }> {
		const { cdp } = state;
		if (TAB_MEMBERS.has(call.member)) return tabs(state, call);
		const input = call.input as { tab_id?: string };
		const tab = await tabFor(state, input.tab_id);
		const s = await session(state, tab);
		const send = <T = Record<string, unknown>>(method: string, params: object = {}) => cdp.send<T>(method, params, s);

		switch (call.member) {
			case "navigate":
				return navigate(state, tab, s, call.input);
			case "screenshot": {
				await front(state, tab, s);
				const { data } = await send<{ data: string }>("Page.captureScreenshot", { format: "png" });
				return { image: data };
			}
			case "zoom": {
				const [x0, y0, x1, y1] = call.input.region;
				if (x1 <= x0 || y1 <= y0) throw new Error(`zoom region ${JSON.stringify(call.input.region)} is empty`);
				await front(state, tab, s);
				const viewport = await viewportOf(send);
				const scale = Math.min(viewport.width / (x1 - x0), viewport.height / (y1 - y0), 8);
				const { data } = await send<{ data: string }>("Page.captureScreenshot", {
					format: "png",
					clip: { x: x0 + viewport.pageX, y: y0 + viewport.pageY, width: x1 - x0, height: y1 - y0, scale },
				});
				return { image: data };
			}
			case "left_click":
			case "right_click":
			case "middle_click":
			case "double_click":
			case "triple_click": {
				const button: Button =
					call.member === "right_click" ? "right" : call.member === "middle_click" ? "middle" : "left";
				const count = call.member === "double_click" ? 2 : call.member === "triple_click" ? 3 : 1;
				const { target, modifiers } = call.input as BrowserInputs["left_click"];
				await front(state, tab, s);
				const [x, y] = await point(tab, send, target);
				const bits = modifierBits(parseModifiers(modifiers));
				await mouse(send, "mouseMoved", x, y, { modifiers: bits, buttons: tab.leftDown ? 1 : 0 });
				for (let n = 1; n <= count; n++) {
					await mouse(send, "mousePressed", x, y, {
						button,
						clickCount: n,
						modifiers: bits,
						buttons: BUTTON_BITS[button],
					});
					await mouse(send, "mouseReleased", x, y, { button, clickCount: n, modifiers: bits });
				}
				const what = target.type === "ref" ? `element ${target.ref}` : `(${x}, ${y})`;
				const verb = { left: "Clicked", right: "Right-clicked", middle: "Middle-clicked" }[button];
				return { text: `${count === 2 ? "Double-clicked" : count === 3 ? "Triple-clicked" : verb} ${what}.` };
			}
			case "hover": {
				await front(state, tab, s);
				const [x, y] = await point(tab, send, call.input.target);
				await mouse(send, "mouseMoved", x, y, { buttons: tab.leftDown ? 1 : 0 });
				return { text: `Moved the pointer over ${describe(call.input.target, x, y)}.` };
			}
			case "left_click_drag": {
				await front(state, tab, s);
				const { from, target } = call.input;
				await mouse(send, "mouseMoved", from.x, from.y);
				await mouse(send, "mousePressed", from.x, from.y, { button: "left", clickCount: 1, buttons: 1 });
				for (let step = 1; step <= 5; step++) {
					const x = Math.round(from.x + ((target.x - from.x) * step) / 5);
					const y = Math.round(from.y + ((target.y - from.y) * step) / 5);
					await mouse(send, "mouseMoved", x, y, { button: "left", buttons: 1 });
				}
				await mouse(send, "mouseReleased", target.x, target.y, { button: "left", clickCount: 1 });
				return { text: `Dragged from (${from.x}, ${from.y}) to (${target.x}, ${target.y}).` };
			}
			case "left_mouse_down":
			case "left_mouse_up": {
				await front(state, tab, s);
				const { x, y } = call.input.target;
				const down = call.member === "left_mouse_down";
				await mouse(send, "mouseMoved", x, y, { buttons: tab.leftDown ? 1 : 0 });
				await mouse(send, down ? "mousePressed" : "mouseReleased", x, y, {
					button: "left",
					clickCount: 1,
					...(down ? { buttons: 1 } : {}),
				});
				tab.leftDown = down;
				return { text: `${down ? "Pressed" : "Released"} the left button at (${x}, ${y}).` };
			}
			case "mouse_move": {
				await front(state, tab, s);
				const { x, y } = call.input.target;
				await mouse(send, "mouseMoved", x, y, {
					buttons: tab.leftDown ? 1 : 0,
					...(tab.leftDown ? { button: "left" } : {}),
				});
				return { text: `Moved the pointer to (${x}, ${y}).` };
			}
			case "scroll": {
				await front(state, tab, s);
				const { target, scroll_direction: direction } = call.input;
				const amount = call.input.scroll_amount ?? 3;
				const delta = amount * WHEEL_NOTCH;
				await mouse(send, "mouseMoved", target.x, target.y);
				await mouse(send, "mouseWheel", target.x, target.y, {
					deltaX: direction === "left" ? -delta : direction === "right" ? delta : 0,
					deltaY: direction === "up" ? -delta : direction === "down" ? delta : 0,
				});
				await sleep(150, undefined, { signal: context.abortSignal });
				return { text: `Scrolled ${direction} ${amount} at (${target.x}, ${target.y}).` };
			}
			case "scroll_to": {
				const backendNodeId = node(tab, call.input.target.ref);
				await stale(call.input.target.ref, send("DOM.scrollIntoViewIfNeeded", { backendNodeId }));
				return { text: `Scrolled ${call.input.target.ref} into view.` };
			}
			case "type": {
				await front(state, tab, s);
				const lines = call.input.text.replaceAll("\r\n", "\n").split("\n");
				for (const [index, line] of lines.entries()) {
					if (line !== "") await send("Input.insertText", { text: line });
					if (index < lines.length - 1) await press(send, parseChord("Enter"));
				}
				return { text: "Typed the text." };
			}
			case "key": {
				await front(state, tab, s);
				const chords = call.input.text.trim().split(/\s+/).map(parseChord);
				for (let n = 0; n < (call.input.repeat ?? 1); n++) for (const chord of chords) await press(send, chord);
				return {
					text: `Pressed ${call.input.text.trim()}${(call.input.repeat ?? 1) > 1 ? ` ${call.input.repeat} times` : ""}.`,
				};
			}
			case "hold_key": {
				await front(state, tab, s);
				const chords = call.input.text.trim().split(/\s+/).map(parseChord);
				const held: { def: KeyDefinition; bits: number }[] = [];
				let mods: Modifier[] = [];
				for (const chord of chords) {
					for (const modifier of chord.modifiers) {
						mods = [...mods, modifier];
						held.push({ def: keyDefinition(modifier), bits: modifierBits(mods) });
					}
					if (chord.key) held.push({ def: chord.key, bits: modifierBits(mods) });
				}
				for (const { def, bits } of held) await keyEvent(send, "rawKeyDown", def, bits);
				try {
					await sleep(call.input.duration * 1000, undefined, { signal: context.abortSignal });
				} finally {
					for (const { def, bits } of held.reverse()) await keyEvent(send, "keyUp", def, bits);
				}
				return { text: `Held ${call.input.text.trim()} for ${call.input.duration} s.` };
			}
			case "wait":
				await sleep(call.input.duration * 1000, undefined, { signal: context.abortSignal });
				return { text: `Waited ${call.input.duration} s.` };
			case "read_page":
				return { text: await readPage(tab, send, call.input) };
			case "find":
				return { text: await find(tab, send, call.input.query) };
			case "get_page_text": {
				const page = await inWorld<{ title: string; url: string; text: string }>(
					state,
					tab,
					s,
					`(() => {
						const root = document.querySelector("main, [role=main]") ?? document.querySelector("article") ?? document.body;
						return { title: document.title, url: location.href, text: root ? root.innerText : "" };
					})()`,
				);
				const text = page.text.replace(/\n{3,}/g, "\n\n").trim();
				return {
					text: cap(
						`${page.title}\n${page.url}\n\n${text || "(the page has no visible text)"}`,
						TEXT_LIMIT,
						"get_page_text",
					),
				};
			}
			case "form_input":
				return { text: await formInput(state, tab, s, call.input.target.ref, call.input.value) };
			case "file_upload": {
				if (call.input.document_ids?.length)
					throw new Error("document_ids are not supported here; pass paths on the browser's machine");
				if (!call.input.paths?.length) throw new Error("file_upload needs paths");
				const backendNodeId = node(tab, call.input.target.ref);
				await stale(
					call.input.target.ref,
					send("DOM.setFileInputFiles", { files: call.input.paths, backendNodeId }),
				);
				return { text: `Chose ${call.input.paths.length} file(s) for ${call.input.target.ref}.` };
			}
			case "read_console": {
				const lines = tab.console.splice(0);
				return {
					text:
						lines.length > 0
							? cap(lines.join("\n"), READ_LIMIT, "read_console")
							: "No console messages since the last read.",
				};
			}
			case "read_network": {
				const requests = [...tab.network.values()];
				tab.network.clear();
				if (requests.length === 0) return { text: "No network requests since the last read." };
				const lines = requests.map((request) => {
					const ms = request.end === undefined ? "" : ` ${Math.round((request.end - request.start) * 1000)} ms`;
					const outcome =
						request.error !== undefined
							? `failed: ${request.error}`
							: request.status === undefined
								? "pending"
								: `${request.status} ${request.mimeType ?? ""}`.trim();
					return `${request.method} ${request.url} -> ${outcome}${ms}`;
				});
				return { text: cap(lines.join("\n"), READ_LIMIT, "read_network") };
			}
			case "javascript_exec": {
				const { result, exceptionDetails } = await send<{
					result: { type: string; value?: unknown; description?: string; unserializableValue?: string };
					exceptionDetails?: { text: string; exception?: { description?: string } };
				}>("Runtime.evaluate", {
					expression: call.input.text,
					returnByValue: true,
					awaitPromise: true,
					replMode: true,
					userGesture: true,
					timeout: 30_000,
				});
				if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
				const value =
					result.type === "undefined"
						? "undefined"
						: typeof result.value === "string"
							? result.value
							: result.value !== undefined
								? JSON.stringify(result.value)
								: (result.unserializableValue ?? result.description ?? result.type);
				return { text: cap(value, READ_LIMIT, "javascript_exec") };
			}
			default:
				throw new Error(`${call.member} is not supported`);
		}
	}

	async function tabs(state: Connection, call: BrowserCall): Promise<{ withState: true }> {
		const { cdp } = state;
		switch (call.member) {
			case "new_tab": {
				const tab = await newTab(state);
				state.active = tab.id;
				break;
			}
			case "list_tabs":
				break;
			case "switch_tab": {
				const tab = await tabFor(state, call.input.tab_id);
				await cdp.send("Target.activateTarget", { targetId: tab.targetId });
				state.active = tab.id;
				state.front = tab.id;
				break;
			}
			case "close_tab": {
				const tab = await tabFor(state, call.input.tab_id);
				await cdp.send("Target.closeTarget", { targetId: tab.targetId });
				tabIds.delete(tab.targetId);
				state.byTarget.delete(tab.targetId);
				state.tabs.delete(tab.id);
				if (tab.sessionId !== undefined) state.bySession.delete(tab.sessionId);
				if (state.front === tab.id) state.front = undefined;
				if (state.active === tab.id) {
					state.active = [...state.tabs.keys()].at(-1);
					const next = state.active === undefined ? undefined : state.tabs.get(state.active);
					if (next !== undefined) {
						await cdp.send("Target.activateTarget", { targetId: next.targetId });
						state.front = next.id;
					}
				}
				break;
			}
			default:
				throw new Error(`${call.member} is not a tab action`);
		}
		return { withState: true };
	}

	async function navigate(
		state: Connection,
		tab: Tab,
		sessionId: string,
		input: BrowserInputs["navigate"],
	): Promise<{ text: string; withState: boolean }> {
		const { cdp } = state;
		const send = <T = Record<string, unknown>>(method: string, params: object = {}) =>
			cdp.send<T>(method, params, sessionId);
		const before = await targetInfo(cdp, tab);
		const keyword = input.url.trim().toLowerCase();
		const loaded = cdp.waitFor("Page.loadEventFired", (_params, sid) => sid === sessionId, loadTimeoutMs);
		let waits = true;
		try {
			if (keyword === "back" || keyword === "forward") {
				const history = await send<{ currentIndex: number; entries: { id: number }[] }>(
					"Page.getNavigationHistory",
				);
				const entry = history.entries[history.currentIndex + (keyword === "back" ? -1 : 1)];
				if (entry === undefined) throw new Error(`there is no page to go ${keyword} to`);
				// A new document loads; one restored from the back-forward cache, or an entry in the same document, does not.
				let loads = false;
				const committed = cdp.waitFor(
					"Page.frameNavigated",
					(params, sid) => {
						if (sid !== sessionId || (params.frame as { parentId?: string }).parentId !== undefined) return false;
						loads = params.type !== "BackForwardCacheRestore";
						return true;
					},
					loadTimeoutMs,
				);
				const within = cdp.waitFor(
					"Page.navigatedWithinDocument",
					(_params, sid) => sid === sessionId,
					loadTimeoutMs,
				);
				try {
					await send("Page.navigateToHistoryEntry", { entryId: entry.id });
					await Promise.race([committed.promise, within.promise]);
				} finally {
					committed.cancel();
					within.cancel();
				}
				waits = loads;
			} else if (keyword === "reload") {
				await send("Page.reload");
			} else {
				const url = checkUrl(input.url, options.allowHosts);
				const result = await send<{ loaderId?: string; errorText?: string }>("Page.navigate", { url });
				if (result.errorText) throw new Error(`could not open ${url}: ${result.errorText}`);
				waits = result.loaderId !== undefined; // a same-document navigation loads nothing
			}
		} catch (cause) {
			loaded.cancel();
			throw cause;
		}
		if (!waits) loaded.cancel();
		const done = waits ? await loaded.promise : true;
		const after = await targetInfo(cdp, tab);
		if (
			options.allowHosts !== undefined &&
			/^https?:/.test(after.url) &&
			!allowed(new URL(after.url).hostname, options.allowHosts)
		) {
			const blank = cdp.waitFor("Page.loadEventFired", (_params, sid) => sid === sessionId, loadTimeoutMs);
			await send("Page.navigate", { url: "about:blank" });
			await blank.promise;
			throw new Error(`the page went to ${new URL(after.url).hostname}, which is not on this browser's allowlist`);
		}
		const verb =
			keyword === "back"
				? "Went back to"
				: keyword === "forward"
					? "Went forward to"
					: keyword === "reload"
						? "Reloaded"
						: "Navigated to";
		return {
			text: `${verb} ${after.url}${done ? "" : "; the page is still loading"}.`,
			withState: after.url !== before.url || after.title !== before.title,
		};
	}

	async function inWorld<T>(state: Connection, tab: Tab, sessionId: string, expression: string): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			const contextId = await world(state, tab, sessionId);
			try {
				const { result, exceptionDetails } = await state.cdp.send<{
					result: { value?: unknown };
					exceptionDetails?: { text: string; exception?: { description?: string } };
				}>("Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true }, sessionId);
				if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
				return result.value as T;
			} catch (cause) {
				// The page navigated since the world was made.
				if (attempt > 0 || !(cause instanceof CdpError)) throw cause;
				tab.world = undefined;
			}
		}
	}

	/** An isolated world in the tab's page: it sees the DOM, but the page's scripts can't see it. */
	function world(state: Connection, tab: Tab, sessionId: string): Promise<number> {
		tab.world ??= (async () => {
			const { frameTree } = await state.cdp.send<{ frameTree: { frame: { id: string } } }>(
				"Page.getFrameTree",
				{},
				sessionId,
			);
			const { executionContextId } = await state.cdp.send<{ executionContextId: number }>(
				"Page.createIsolatedWorld",
				{ frameId: frameTree.frame.id, worldName: "gbot" },
				sessionId,
			);
			return executionContextId;
		})();
		const made = tab.world;
		made.catch(() => {
			if (tab.world === made) tab.world = undefined;
		});
		return made;
	}

	async function formInput(
		state: Connection,
		tab: Tab,
		sessionId: string,
		ref: string,
		value: string | number | boolean,
	) {
		const backendNodeId = node(tab, ref);
		const executionContextId = await world(state, tab, sessionId);
		const { object } = await stale(
			ref,
			state.cdp.send<{ object: { objectId: string } }>(
				"DOM.resolveNode",
				{ backendNodeId, executionContextId },
				sessionId,
			),
		);
		const { result } = await state.cdp.send<{ result: { value: string } }>(
			"Runtime.callFunctionOn",
			{
				objectId: object.objectId,
				arguments: [{ value }],
				returnByValue: true,
				functionDeclaration: `function (value) {
					const el = this;
					const fire = () => {
						el.dispatchEvent(new Event("input", { bubbles: true }));
						el.dispatchEvent(new Event("change", { bubbles: true }));
					};
					if (el instanceof HTMLSelectElement) {
						const wanted = String(value).trim();
						const option = [...el.options].find((o) => o.value === wanted) ?? [...el.options].find((o) => o.text.trim() === wanted);
						if (!option) return "!no option " + JSON.stringify(wanted) + " in this select";
						el.value = option.value;
						fire();
						return "Selected " + JSON.stringify(option.text.trim()) + ".";
					}
					if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
						el.checked = value === true || value === "true";
						fire();
						return el.checked ? "Checked it." : "Unchecked it.";
					}
					if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
						el.focus();
						el.value = String(value);
						fire();
						return "Set the value.";
					}
					if (el instanceof HTMLElement && el.isContentEditable) {
						el.focus();
						el.textContent = String(value);
						fire();
						return "Set the text.";
					}
					return "!" + el.nodeName.toLowerCase() + " is not a form field";
				}`,
			},
			sessionId,
		);
		if (result.value.startsWith("!")) throw new Error(`${ref}: ${result.value.slice(1)}`);
		return `${ref}: ${result.value}`;
	}

	async function readPage(tab: Tab, send: Send, input: BrowserInputs["read_page"]): Promise<string> {
		const tree = await axTree(send);
		const visible = input.filter === "all" ? () => true : await visibility(send, tree);
		const depth = input.depth ?? DEFAULT_DEPTH;
		let start = tree.root;
		if (input.ref !== undefined) {
			const backend = node(tab, input.ref);
			const found = tree.nodes.find((candidate) => candidate.backendDOMNodeId === backend);
			if (found === undefined) throw new Error(`Error: ${input.ref} is stale or not found on the current page.`);
			start = found;
		}
		const lines: string[] = [];
		if (input.filter === "interactive") {
			const walk = (current: AxNode) => {
				if (!current.ignored && INTERACTIVE_ROLES.has(role(current)) && visible(current))
					lines.push(line(tab, current, 0));
				for (const child of children(tree, current)) walk(child);
			};
			walk(start);
		} else {
			const walk = (current: AxNode, level: number, parentName: string) => {
				if (level >= depth) return;
				const shown = shows(current, parentName) && visible(current);
				if (shown) lines.push(line(tab, current, level));
				const name = shown ? text(current.name) : parentName;
				for (const child of children(tree, current)) walk(child, shown ? level + 1 : level, name);
			};
			walk(start, 0, "");
		}
		if (lines.length === 0)
			return input.filter === "interactive" ? "No interactive elements are visible." : "The page shows no elements.";
		return cap(lines.join("\n"), READ_LIMIT, "read_page", "pass a smaller depth or a ref to read one part");
	}

	async function find(tab: Tab, send: Send, query: string): Promise<string> {
		const tree = await axTree(send);
		const visible = await visibility(send, tree);
		const words = query
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter((word) => word.length > 1 && !STOP_WORDS.has(word));
		if (words.length === 0) throw new Error(`find needs a description, such as "search field"`);
		const scored = tree.nodes
			.filter(
				(candidate) =>
					!candidate.ignored &&
					candidate.backendDOMNodeId !== undefined &&
					!SKIPPED_ROLES.has(role(candidate)) &&
					role(candidate) !== "StaticText",
			)
			.map((candidate, order) => {
				const name = text(candidate.name).toLowerCase();
				const kind = role(candidate).toLowerCase();
				const extra =
					`${text(candidate.value)} ${text(candidate.description)} ${property(candidate, "placeholder")}`.toLowerCase();
				let score = 0;
				for (const word of words) {
					if (name.includes(word)) score += 2;
					if (kind.includes(word) || (word === "field" && /textbox|searchbox|combobox/.test(kind))) score += 1.5;
					if (extra.includes(word)) score += 1;
				}
				if (score > 0 && INTERACTIVE_ROLES.has(kind)) score += 0.5;
				if (score > 0 && visible(candidate)) score += 0.25;
				return { candidate, score, order };
			})
			.filter((entry) => entry.score > 0)
			.sort((a, b) => b.score - a.score || a.order - b.order)
			.slice(0, 20);
		if (scored.length === 0) return `No elements match ${JSON.stringify(query)}.`;
		return scored
			.map(({ candidate }) => `${line(tab, candidate, 0)}${visible(candidate) ? "" : " (off screen)"}`)
			.join("\n");
	}

	function line(tab: Tab, current: AxNode, level: number): string {
		const indent = "  ".repeat(level);
		const kind = role(current);
		const name = clip(text(current.name));
		if (kind === "StaticText") return `${indent}text ${JSON.stringify(name)}`;
		const attrs: string[] = [];
		const value = text(current.value);
		if (value !== "" && value !== name) attrs.push(`value=${JSON.stringify(clip(value))}`);
		const level_ = property(current, "level");
		if (kind === "heading" && level_ !== "") attrs.push(`level=${level_}`);
		const checked = property(current, "checked");
		if (checked === "true") attrs.push("checked");
		else if (checked === "false") attrs.push("unchecked");
		else if (checked === "mixed") attrs.push("mixed");
		const expanded = property(current, "expanded");
		if (expanded !== "") attrs.push(expanded === "true" ? "expanded" : "collapsed");
		for (const flag of ["disabled", "selected", "focused", "required"])
			if (property(current, flag) === "true") attrs.push(flag);
		const ref = current.backendDOMNodeId === undefined ? "" : ` [${refFor(tab, current.backendDOMNodeId)}]`;
		return `${indent}${kind}${name === "" ? "" : ` ${JSON.stringify(name)}`}${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}${ref}`;
	}
}

type Send = <T = Record<string, unknown>>(method: string, params?: object) => Promise<T>;

const STOP_WORDS = new Set([
	"the",
	"a",
	"an",
	"to",
	"of",
	"for",
	"in",
	"on",
	"and",
	"or",
	"with",
	"that",
	"this",
	"is",
]);

interface Tree {
	readonly nodes: readonly AxNode[];
	readonly byId: ReadonlyMap<string, AxNode>;
	readonly root: AxNode;
	/** For each node inside a frame, the `iframe` element's node in the frame around it. */
	readonly frameOwner: ReadonlyMap<string, AxNode>;
}

interface FrameTree {
	readonly frame: { readonly id: string };
	readonly childFrames?: readonly FrameTree[];
}

/**
 * The page's accessibility tree, with the documents of its frames joined in under their `iframe` elements. Frames from
 * another site run in another process and are left out; Claude reaches into them by coordinates.
 */
async function axTree(send: Send): Promise<Tree> {
	const { nodes } = await send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree");
	const all = [...nodes];
	const byId = new Map(nodes.map((node) => [node.nodeId, node]));
	const root = nodes.find((node) => node.parentId === undefined) ?? nodes[0];
	if (root === undefined) throw new Error("the page has no accessibility tree yet; wait and try again");
	const frameOwner = new Map<string, AxNode>();
	const { frameTree } = await send<{ frameTree: FrameTree }>("Page.getFrameTree");
	const frames: string[] = [];
	const collect = (tree: FrameTree) => {
		for (const child of tree.childFrames ?? []) {
			frames.push(child.frame.id);
			collect(child);
		}
	};
	collect(frameTree);
	// Parents come before their children, so each frame's owner is already in the tree when the frame joins it.
	for (const frameId of frames) {
		try {
			const [{ nodes: inner }, { backendNodeId }] = await Promise.all([
				send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId }),
				send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId }),
			]);
			const owner = all.find((node) => node.backendDOMNodeId === backendNodeId);
			const innerRoot = inner.find((node) => node.parentId === undefined);
			if (owner === undefined || innerRoot === undefined) continue;
			// Node IDs are per document; prefix them so the frames' IDs can't collide.
			const renamed = inner.map(
				(node): AxNode => ({
					...node,
					nodeId: `${frameId}:${node.nodeId}`,
					...(node.childIds === undefined ? {} : { childIds: node.childIds.map((id) => `${frameId}:${id}`) }),
					...(node.parentId === undefined ? {} : { parentId: `${frameId}:${node.parentId}` }),
				}),
			);
			for (const node of renamed) {
				byId.set(node.nodeId, node);
				frameOwner.set(node.nodeId, owner);
				all.push(node);
			}
			const joined: AxNode = { ...owner, childIds: [...(owner.childIds ?? []), `${frameId}:${innerRoot.nodeId}`] };
			byId.set(owner.nodeId, joined);
			all[all.indexOf(owner)] = joined;
			for (const [id, framed] of frameOwner) if (framed === owner) frameOwner.set(id, joined);
		} catch (cause) {
			// A frame in another process has no tree here, and a frame can go away while we read.
			if (!(cause instanceof CdpError)) throw cause;
		}
	}
	return { nodes: all, byId, root: byId.get(root.nodeId) ?? root, frameOwner };
}

function children(tree: Tree, current: AxNode): AxNode[] {
	return (current.childIds ?? [])
		.map((id) => tree.byId.get(id))
		.filter((child): child is AxNode => child !== undefined);
}

/** Which nodes are in the viewport, from the page's layout: a node without a box counts if a descendant does. */
async function visibility(send: Send, tree: Tree): Promise<(node: AxNode) => boolean> {
	const [snapshot, viewport] = await Promise.all([
		send<{
			documents: {
				nodes: { backendNodeId: number[] };
				layout: { nodeIndex: number[]; bounds: number[][] };
				scrollOffsetX?: number;
				scrollOffsetY?: number;
			}[];
		}>("DOMSnapshot.captureSnapshot", { computedStyles: [] }),
		viewportOf(send),
	]);
	const boxes = new Map<number, boolean>();
	for (const [n, doc] of snapshot.documents.entries()) {
		const left = doc.scrollOffsetX ?? viewport.pageX;
		const top = doc.scrollOffsetY ?? viewport.pageY;
		doc.layout.nodeIndex.forEach((index, i) => {
			const [x = 0, y = 0, width = 0, height = 0] = doc.layout.bounds[i] ?? [];
			const backend = doc.nodes.backendNodeId[index];
			if (backend === undefined) return;
			// A frame's document counts what has a box; the frame's own element says whether the frame is in view.
			const inside =
				width > 0 &&
				height > 0 &&
				(n > 0 || (x < left + viewport.width && x + width > left && y < top + viewport.height && y + height > top));
			boxes.set(backend, (boxes.get(backend) ?? false) || inside);
		});
	}
	const memo = new Map<string, boolean>();
	const visible = (node: AxNode): boolean => {
		const known = memo.get(node.nodeId);
		if (known !== undefined) return known;
		memo.set(node.nodeId, false);
		const owner = tree.frameOwner.get(node.nodeId);
		const own = node.backendDOMNodeId === undefined ? undefined : boxes.get(node.backendDOMNodeId);
		const result = (owner === undefined || visible(owner)) && (own ?? children(tree, node).some(visible));
		memo.set(node.nodeId, result);
		return result;
	};
	return visible;
}

async function viewportOf(send: Send): Promise<{ pageX: number; pageY: number; width: number; height: number }> {
	const metrics = await send<{
		cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
	}>("Page.getLayoutMetrics");
	const v = metrics.cssVisualViewport;
	return { pageX: v.pageX, pageY: v.pageY, width: v.clientWidth, height: v.clientHeight };
}

/** Whether `read_page` shows a node: elements with a role, name or shape; text unless its parent's name says it. */
function shows(node: AxNode, parentName: string): boolean {
	if (node.ignored) return false;
	const kind = role(node);
	if (SKIPPED_ROLES.has(kind)) return false;
	const name = text(node.name);
	if (kind === "StaticText") return name !== "" && !parentName.includes(name);
	return INTERACTIVE_ROLES.has(kind) || STRUCTURE_ROLES.has(kind) || name !== "";
}

function role(node: AxNode): string {
	return text(node.role);
}

function text(value: AxValue | undefined): string {
	const raw = value?.value;
	return raw === undefined || raw === null ? "" : String(raw).replace(/\s+/g, " ").trim();
}

function property(node: AxNode, name: string): string {
	return text(node.properties?.find((candidate) => candidate.name === name)?.value);
}

function clip(value: string): string {
	return value.length > 200 ? `${value.slice(0, 199)}…` : value;
}

function cap(value: string, limit: number, member: string, hint = "narrow what you read"): string {
	if (value.length <= limit) return value;
	return `${value.slice(0, limit)}\n[${member} output cut at ${limit.toLocaleString("en-US")} characters; ${hint}]`;
}

function refFor(tab: Tab, backendNodeId: number): string {
	let ref = tab.refOf.get(backendNodeId);
	if (ref === undefined) {
		ref = `ref_${tab.nextRef++}`;
		tab.refOf.set(backendNodeId, ref);
		tab.refs.set(ref, backendNodeId);
	}
	return ref;
}

function node(tab: Tab, ref: string): number {
	const backendNodeId = tab.refs.get(ref);
	if (backendNodeId === undefined) throw new Error(`Error: ${ref} is stale or not found on the current page.`);
	return backendNodeId;
}

/** A CDP call on a referenced node; a node that is gone reads as a stale reference. */
async function stale<T>(ref: string, call: Promise<T>): Promise<T> {
	try {
		return await call;
	} catch (cause) {
		if (cause instanceof CdpError) throw new Error(`Error: ${ref} is stale or not found on the current page.`);
		throw cause;
	}
}

async function point(tab: Tab, send: Send, target: BrowserTarget): Promise<[number, number]> {
	if (target.type === "coordinate") return [target.x, target.y];
	const backendNodeId = node(tab, target.ref);
	await stale(target.ref, send("DOM.scrollIntoViewIfNeeded", { backendNodeId }));
	const { quads } = await stale(target.ref, send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId }));
	const quad = quads[0];
	if (quad === undefined || quad.length < 8) throw new Error(`${target.ref} has no box on the page; it may be hidden`);
	const x = ((quad[0] ?? 0) + (quad[2] ?? 0) + (quad[4] ?? 0) + (quad[6] ?? 0)) / 4;
	const y = ((quad[1] ?? 0) + (quad[3] ?? 0) + (quad[5] ?? 0) + (quad[7] ?? 0)) / 4;
	return [Math.round(x), Math.round(y)];
}

function describe(target: BrowserTarget, x: number, y: number): string {
	return target.type === "ref" ? target.ref : `(${x}, ${y})`;
}

function mouse(send: Send, type: string, x: number, y: number, extra: object = {}) {
	return send("Input.dispatchMouseEvent", { type, x, y, ...extra });
}

function keyEvent(
	send: Send,
	type: "keyDown" | "rawKeyDown" | "keyUp",
	def: KeyDefinition,
	modifiers: number,
	text?: string,
) {
	return send("Input.dispatchKeyEvent", {
		type,
		key: def.key,
		code: def.code,
		windowsVirtualKeyCode: def.keyCode,
		nativeVirtualKeyCode: def.keyCode,
		modifiers,
		location: def.location ?? 0,
		...(text === undefined ? {} : { text, unmodifiedText: text }),
	});
}

/** Press and release a chord: modifiers down in order, the key, then the modifiers up in reverse. */
async function press(send: Send, chord: { readonly modifiers: readonly Modifier[]; readonly key?: KeyDefinition }) {
	const down: Modifier[] = [];
	for (const modifier of chord.modifiers) {
		down.push(modifier);
		await keyEvent(send, "rawKeyDown", keyDefinition(modifier), modifierBits(down));
	}
	const bits = modifierBits(down);
	if (chord.key !== undefined) {
		// Typing modifiers (none, or Shift) keep the key's text, so the page sees a character typed.
		const typing = chord.modifiers.every((modifier) => modifier === "Shift");
		const shifted =
			chord.modifiers.includes("Shift") && chord.key.text?.length === 1
				? chord.key.text.toUpperCase()
				: chord.key.text;
		const text = typing ? shifted : undefined;
		await keyEvent(send, text === undefined ? "rawKeyDown" : "keyDown", chord.key, bits, text);
		await keyEvent(send, "keyUp", chord.key, bits);
	}
	for (const modifier of [...down].reverse()) {
		down.pop();
		await keyEvent(send, "keyUp", keyDefinition(modifier), modifierBits(down));
	}
}

async function targetInfo(cdp: CdpConnection, tab: Tab): Promise<{ url: string; title: string }> {
	const { targetInfo } = await cdp.send<{ targetInfo: TargetInfo }>("Target.getTargetInfo", {
		targetId: tab.targetId,
	});
	tab.url = targetInfo.url;
	tab.title = targetInfo.title;
	return { url: targetInfo.url, title: targetInfo.title };
}

/** The URL `navigate` opens: https when no scheme is given, and only http or https. */
export function checkUrl(url: string, allowHosts?: readonly string[]): string {
	let text = url.trim();
	// A scheme is letters then a colon, not a host and port such as localhost:3000.
	if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d)/.test(text)) text = `https://${text}`;
	let parsed: URL;
	try {
		parsed = new URL(text);
	} catch {
		throw new Error(`${JSON.stringify(url)} is not a URL`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`only http and https URLs can be opened, not ${parsed.protocol.slice(0, -1)}`);
	}
	if (allowHosts !== undefined && !allowed(parsed.hostname, allowHosts)) {
		throw new Error(`${parsed.hostname} is not on this browser's allowlist`);
	}
	return parsed.href;
}

function allowed(host: string, allowHosts: readonly string[]): boolean {
	const name = host.toLowerCase();
	return allowHosts.some((entry) => {
		const allowedHost = entry.toLowerCase().replace(/^\.+/, "");
		return name === allowedHost || name.endsWith(`.${allowedHost}`);
	});
}
