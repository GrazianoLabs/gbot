// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	defineTool,
	type Extension,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { type Static, type TSchema, Type } from "typebox";
import { batchHalted, endBatchHook, haltBatch } from "./batch.ts";
import {
	BROWSER_MEMBERS,
	BROWSER_TOOL_PREFIX,
	type BrowserMember,
	type BrowserResultDetails,
	type BrowserState,
	OPTIONAL_BROWSER_MEMBERS,
	type OptionalBrowserMember,
} from "./toolset.ts";

/** The text the API expects for every browser action after a failed one in the same batch. */
export const BROWSER_NOT_EXECUTED = "Not executed: an earlier action in this turn failed.";

const TabId = Type.Optional(Type.String({ description: "The tab to act on; default the active tab" }));
const CoordinateTarget = Type.Object({
	type: Type.Literal("coordinate"),
	x: Type.Integer({ minimum: 0 }),
	y: Type.Integer({ minimum: 0 }),
});
const RefTarget = Type.Object({ type: Type.Literal("ref"), ref: Type.String({ description: "Such as ref_2" }) });
const Target = Type.Union([CoordinateTarget, RefTarget]);
const Modifiers = Type.Optional(Type.String({ description: "Keys to hold, such as shift or ctrl+shift" }));
const Seconds = Type.Number({ minimum: 0, maximum: 30 });
const click = Type.Object({ target: Target, modifiers: Modifiers, tab_id: TabId });
const at = Type.Object({ target: CoordinateTarget, tab_id: TabId });
const tabOnly = Type.Object({ tab_id: TabId });

/** Each member's input, as the API defines it. */
export const BROWSER_INPUTS = {
	navigate: Type.Object({
		url: Type.String({ description: "An http or https URL, or back, forward or reload" }),
		tab_id: TabId,
	}),
	screenshot: tabOnly,
	zoom: Type.Object({
		region: Type.Tuple([Type.Integer(), Type.Integer(), Type.Integer(), Type.Integer()], {
			description: "[x0, y0, x1, y1] in viewport pixels",
		}),
		tab_id: TabId,
	}),
	left_click: click,
	right_click: click,
	middle_click: click,
	double_click: click,
	triple_click: click,
	hover: Type.Object({ target: Target, tab_id: TabId }),
	left_click_drag: Type.Object({ from: CoordinateTarget, target: CoordinateTarget, tab_id: TabId }),
	left_mouse_down: at,
	left_mouse_up: at,
	mouse_move: at,
	scroll: Type.Object({
		target: CoordinateTarget,
		scroll_direction: Type.Union([
			Type.Literal("up"),
			Type.Literal("down"),
			Type.Literal("left"),
			Type.Literal("right"),
		]),
		scroll_amount: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
		tab_id: TabId,
	}),
	scroll_to: Type.Object({ target: RefTarget, tab_id: TabId }),
	type: Type.Object({ text: Type.String(), tab_id: TabId }),
	key: Type.Object({
		text: Type.String({ description: "A key, a chord such as ctrl+a, or a sequence such as Backspace Backspace" }),
		repeat: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
		tab_id: TabId,
	}),
	hold_key: Type.Object({ text: Type.String(), duration: Seconds, tab_id: TabId }),
	wait: Type.Object({ duration: Seconds, tab_id: TabId }),
	read_page: Type.Object({
		filter: Type.Optional(Type.Union([Type.Literal("interactive"), Type.Literal("all")])),
		depth: Type.Optional(Type.Integer({ minimum: 1 })),
		ref: Type.Optional(Type.String()),
		tab_id: TabId,
	}),
	find: Type.Object({ query: Type.String(), tab_id: TabId }),
	get_page_text: tabOnly,
	form_input: Type.Object({
		target: RefTarget,
		value: Type.Union([Type.String(), Type.Number(), Type.Boolean()]),
		tab_id: TabId,
	}),
	file_upload: Type.Object({
		target: RefTarget,
		paths: Type.Optional(Type.Array(Type.String())),
		document_ids: Type.Optional(Type.Array(Type.String())),
		tab_id: TabId,
	}),
	read_console: tabOnly,
	read_network: tabOnly,
	javascript_exec: Type.Object({ text: Type.String(), tab_id: TabId }),
	new_tab: Type.Object({}),
	list_tabs: Type.Object({}),
	switch_tab: Type.Object({ tab_id: Type.String() }),
	close_tab: Type.Object({ tab_id: Type.String() }),
} as const satisfies Record<BrowserMember, TSchema>;

export type BrowserInputs = { [M in BrowserMember]: Static<(typeof BROWSER_INPUTS)[M]> };
export type CoordinateTarget = Static<typeof CoordinateTarget>;
export type RefTarget = Static<typeof RefTarget>;
export type BrowserTarget = CoordinateTarget | RefTarget;

/** One browser action: a member and its input. */
export type BrowserCall = {
	[M in BrowserMember]: { readonly member: M; readonly input: BrowserInputs[M] };
}[BrowserMember];

/**
 * What an action returns: text, a base64 PNG for `screenshot` and `zoom`, and the tab inventory when the action
 * changed it or the API wants it. Tab actions return only `state`.
 */
export interface BrowserResult {
	readonly text?: string;
	readonly image?: string;
	readonly state?: BrowserState;
}

/** A browser the browser use tools work: `cdpBrowser()` for Chrome, `fakeBrowser()` offline. */
export interface Browser {
	/** Run one action. Throw to fail it; the message goes to Claude. */
	run(call: BrowserCall, context: Context): Promise<BrowserResult>;
}

export interface BrowserUseOptions {
	/** Extension name; default `gbot.browser-use`. Give each differently configured instance its own. */
	readonly name?: string;
	/** The browser each call works. Keep one per machine: it holds the tab IDs and element references it handed out. */
	readonly browser: (api: ToolExecutionApi, context: Context) => Browser | Promise<Browser>;
	/** Optional members to turn on, such as `["read_console"]`; they are off by default, as in the API. */
	readonly enable?: readonly OptionalBrowserMember[];
	/** Members to leave out; the request then turns them off in the toolset's `configs`. */
	readonly omit?: readonly BrowserMember[];
}

const DESCRIPTIONS: Readonly<Record<BrowserMember, string>> = {
	navigate: "Open a URL in the tab, or go back, forward or reload.",
	screenshot: "Capture the tab's viewport.",
	zoom: "Capture a region of the viewport, scaled up.",
	left_click: "Click the left button on the target.",
	right_click: "Click the right button on the target.",
	middle_click: "Click the middle button on the target.",
	double_click: "Double-click the target.",
	triple_click: "Triple-click the target.",
	hover: "Move the pointer over the target.",
	left_click_drag: "Press the left button at from, drag to target, and release.",
	left_mouse_down: "Press the left button at the target.",
	left_mouse_up: "Release the left button at the target.",
	mouse_move: "Move the pointer to the target.",
	scroll: "Turn the mouse wheel at the target.",
	scroll_to: "Scroll a referenced element into view.",
	type: "Type text at the keyboard focus.",
	key: "Press a key, a chord or a sequence of them.",
	hold_key: "Hold a key down for duration seconds.",
	wait: "Wait duration seconds.",
	read_page: "Read the page's accessibility tree, with a reference for each element.",
	find: "Find elements that match a description.",
	get_page_text: "Read the page's visible text.",
	form_input: "Set a form field's value.",
	file_upload: "Choose files for a file input.",
	read_console: "Read the console messages since the last read.",
	read_network: "Read the network requests since the last read.",
	javascript_exec: "Run a JavaScript expression in the page and return its value.",
	new_tab: "Open a new tab.",
	list_tabs: "List the open tabs.",
	switch_tab: "Make a tab the active one.",
	close_tab: "Close a tab.",
};

// Reading changes nothing, so these run again after a crash; the rest answer `interrupted`, so nothing happens twice.
const REPLAY_SAFE: ReadonlySet<BrowserMember> = new Set([
	"screenshot",
	"zoom",
	"read_page",
	"find",
	"get_page_text",
	"list_tabs",
	"read_console",
	"read_network",
]);

/**
 * Claude's browser use tools as a pi-durable extension: the members of `browser_toolset_20260801`, run in order on a
 * `Browser`. They are registered as `browser_<member>`, since computer use has tools with the same names, and
 * `withClientToolsets()` sends them to Claude as the toolset. When an action fails, the rest of the batch is answered
 * with `BROWSER_NOT_EXECUTED` instead of running, as the API requires. `file_upload`, `read_console`, `read_network`
 * and `javascript_exec` are off unless `enable` names them.
 */
export function browserUse(options: BrowserUseOptions): Extension {
	const enabled = new Set<string>(options.enable ?? []);
	const omitted = new Set<string>(options.omit ?? []);
	const optional = new Set<string>(OPTIONAL_BROWSER_MEMBERS);
	const members = BROWSER_MEMBERS.filter(
		(member) => !omitted.has(member) && (!optional.has(member) || enabled.has(member)),
	);

	const tools = members.map(
		(member) =>
			defineTool({
				name: `${BROWSER_TOOL_PREFIX}${member}`,
				description: DESCRIPTIONS[member],
				parameters: BROWSER_INPUTS[member],
				replay: REPLAY_SAFE.has(member) ? "safe" : "unsafe",
				executionMode: "sequential",
				execute: async (args, api, context) => {
					if (batchHalted(api.conversationId)) return error(BROWSER_NOT_EXECUTED);
					try {
						const browser = await options.browser(api, context);
						return toolResult(await browser.run({ member, input: args } as BrowserCall, context));
					} catch (cause) {
						haltBatch(api.conversationId);
						const message = cause instanceof Error ? cause.message : String(cause);
						return error(message.startsWith("Error") ? message : `Error: ${message}`);
					}
				},
			}) as ToolRegistration,
	);

	return defineExtension({ name: options.name ?? "gbot.browser-use", tools, hooks: [endBatchHook()] });
}

function toolResult(result: BrowserResult): ToolExecutionResult {
	const output: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [];
	if (result.text !== undefined) output.push({ type: "text", text: result.text });
	if (result.image !== undefined) output.push({ type: "image", data: result.image, mimeType: "image/png" });
	if (result.state === undefined) {
		return { output: output.length > 0 ? output : [{ type: "text", text: "Done." }] };
	}
	const stateOnly = output.length === 0;
	// Other providers see this text; the bridge sends Claude the browser_state block instead, or as well.
	if (stateOnly) output.push({ type: "text", text: describeTabs(result.state) });
	const details: BrowserResultDetails = { browserState: result.state, ...(stateOnly ? { stateOnly } : {}) };
	return { output, details: details as never };
}

/** The tab inventory as text, for providers other than Anthropic. */
export function describeTabs(state: BrowserState): string {
	if (state.tabs.length === 0) return "No tabs are open.";
	return state.tabs
		.map((tab) => `${tab.active ? "* " : "  "}${tab.tab_id}: ${tab.title || "(untitled)"} <${tab.url}>`)
		.join("\n");
}

function error(message: string): ToolExecutionResult {
	return { output: [{ type: "text", text: message }], isError: true };
}
