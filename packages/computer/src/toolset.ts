// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { Models } from "@earendil-works/pi-ai/models";

/** The tool type of Claude's computer use toolset, the only form of computer use Claude Opus 5.5 accepts. */
export const COMPUTER_TOOLSET = "computer_toolset_20260801";

/** The computer toolset's member tools, as Claude names them in `tool_use` blocks and as gbot registers them. */
export const COMPUTER_MEMBERS = [
	"screenshot",
	"zoom",
	"left_click",
	"right_click",
	"middle_click",
	"double_click",
	"triple_click",
	"left_click_drag",
	"mouse_move",
	"left_mouse_down",
	"left_mouse_up",
	"cursor_position",
	"scroll",
	"type",
	"key",
	"hold_key",
	"wait",
] as const;

export type ComputerMember = (typeof COMPUTER_MEMBERS)[number];

/** The tool type of Claude's browser use toolset. */
export const BROWSER_TOOLSET = "browser_toolset_20260801";

/** The browser toolset's member tools, as Claude names them in `tool_use` blocks. */
export const BROWSER_MEMBERS = [
	"navigate",
	"screenshot",
	"zoom",
	"left_click",
	"right_click",
	"middle_click",
	"double_click",
	"triple_click",
	"hover",
	"left_click_drag",
	"left_mouse_down",
	"left_mouse_up",
	"mouse_move",
	"scroll",
	"scroll_to",
	"type",
	"key",
	"hold_key",
	"wait",
	"read_page",
	"find",
	"get_page_text",
	"form_input",
	"file_upload",
	"read_console",
	"read_network",
	"javascript_exec",
	"new_tab",
	"list_tabs",
	"switch_tab",
	"close_tab",
] as const;

export type BrowserMember = (typeof BROWSER_MEMBERS)[number];

/** Browser members the API turns off unless the toolset entry turns them on. */
export const OPTIONAL_BROWSER_MEMBERS = ["file_upload", "read_console", "read_network", "javascript_exec"] as const;

export type OptionalBrowserMember = (typeof OPTIONAL_BROWSER_MEMBERS)[number];

/**
 * gbot registers browser members as `browser_<member>`, since computer use already has tools named `screenshot`,
 * `key` and others, and pi-durable needs each tool name once.
 */
export const BROWSER_TOOL_PREFIX = "browser_";

/** The tab inventory a browser result can carry, as the API's `browser_state` block holds it. */
export interface BrowserState {
	readonly tabs: readonly BrowserTab[];
	readonly state_changes?: readonly BrowserStateChange[];
}

export interface BrowserTab {
	readonly tab_id: string;
	readonly title: string;
	readonly url: string;
	readonly active?: true;
}

export type BrowserStateChange =
	| { readonly type: "tab_opened"; readonly tab_id: string }
	| { readonly type: "download_started"; readonly download_id: string; readonly url: string }
	| {
			readonly type: "download_completed";
			readonly download_id: string;
			readonly url: string;
			readonly path?: string;
			readonly size_bytes?: number;
	  }
	| { readonly type: "download_failed"; readonly download_id: string; readonly url: string; readonly error?: string };

/**
 * What a browser tool keeps in its result's `details` for the bridge: pi-durable results hold only text and images, so
 * the `browser_state` block travels here and the bridge adds it to the request. `stateOnly` results, such as tab
 * changes, send the block alone, as the API requires.
 */
export interface BrowserResultDetails {
	readonly browserState: BrowserState;
	readonly stateOnly?: boolean;
}

interface Toolset {
	readonly type: string;
	readonly name: string;
	readonly members: readonly string[];
	readonly optional: ReadonlySet<string>;
	/** The member a pi-durable tool name stands for, if any. */
	member(tool: string): string | undefined;
}

const computerMembers: ReadonlySet<string> = new Set(COMPUTER_MEMBERS);
const browserMembers: ReadonlySet<string> = new Set(BROWSER_MEMBERS);
const TOOLSETS: readonly Toolset[] = [
	{
		type: COMPUTER_TOOLSET,
		name: "computer",
		members: COMPUTER_MEMBERS,
		optional: new Set(),
		member: (tool) => (computerMembers.has(tool) ? tool : undefined),
	},
	{
		type: BROWSER_TOOLSET,
		name: "browser",
		members: BROWSER_MEMBERS,
		optional: new Set(OPTIONAL_BROWSER_MEMBERS),
		member: (tool) => {
			if (!tool.startsWith(BROWSER_TOOL_PREFIX)) return undefined;
			const member = tool.slice(BROWSER_TOOL_PREFIX.length);
			return browserMembers.has(member) ? member : undefined;
		},
	},
];

// pi-ai asks for this beta when a model lacks eager input streaming; the API rejects it next to a toolset.
const FINE_GRAINED_TOOL_STREAMING = "fine-grained-tool-streaming-2025-05-14";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Turn an Anthropic Messages request that offers toolset members as plain tools into one that uses Claude's client
 * toolsets. For each of the computer and browser toolsets with a member on offer:
 *
 * - the member definitions become one toolset entry, whose `configs` turns off the members not on offer (and turns on
 *   the optional browser members that are);
 * - their `tool_use` blocks carry the member's own name and `"toolset_name"`, and their `tool_result` blocks carry
 *   `"toolset_name"` too;
 * - browser results listed in `browserStates`, by tool call ID, get their `browser_state` block.
 *
 * Returns `undefined`, meaning no change, when the request offers no member. Does not modify `payload`.
 */
export function toClientToolsetRequest(
	payload: unknown,
	browserStates: ReadonlyMap<string, BrowserResultDetails> = new Map(),
): Json | undefined {
	if (!isObject(payload) || !Array.isArray(payload.tools)) return undefined;
	const offered = new Map<Toolset, Set<string>>();
	let cacheControl: unknown;
	const tools: unknown[] = [];
	for (const tool of payload.tools) {
		const name = isObject(tool) && tool.type === undefined && typeof tool.name === "string" ? tool.name : undefined;
		const toolset = name === undefined ? undefined : TOOLSETS.find((candidate) => candidate.member(name));
		if (toolset === undefined || name === undefined) {
			tools.push(tool);
			continue;
		}
		if (!offered.has(toolset)) offered.set(toolset, new Set());
		offered.get(toolset)?.add(toolset.member(name) ?? name);
		cacheControl ??= (tool as Json).cache_control;
	}
	// pi-ai 1.7 keeps the request's tool list fixed for the whole conversation and sends tools that arrive later, such
	// as computer use turned on mid-conversation, by value in `tool_addition` blocks of a system message (and withdraws
	// them with `tool_removal`). A member sent that way would reach the API as a plain tool, so its definition is taken
	// out of the message and the member joins the toolset entry instead.
	const { messages: changedMessages, changed } = hoistToolChanges(payload.messages, offered);
	if (offered.size === 0 && !changed) return undefined;

	for (const toolset of TOOLSETS) {
		const members = offered.get(toolset);
		if (members === undefined) continue;
		const configs: Record<string, { enabled: boolean }> = {};
		for (const member of toolset.members) {
			const on = members.has(member);
			if (on === toolset.optional.has(member)) configs[member] = { enabled: on };
		}
		tools.push({ type: toolset.type, ...(Object.keys(configs).length > 0 ? { configs } : {}) });
	}
	// pi-ai puts the cache breakpoint on the last tool, which is now the last toolset entry.
	if (cacheControl !== undefined) tools[tools.length - 1] = { ...(tools.at(-1) as Json), cache_control: cacheControl };

	const calls = new Map<string, Toolset>();
	const messages = Array.isArray(changedMessages)
		? changedMessages.map((message) => {
				if (!isObject(message) || !Array.isArray(message.content)) return message;
				const content = message.content.map((block) => {
					if (!isObject(block)) return block;
					if (block.type === "tool_use" && typeof block.name === "string") {
						const toolset = TOOLSETS.find(
							(candidate) => offered.has(candidate) && candidate.member(String(block.name)),
						);
						if (toolset === undefined) return block;
						calls.set(String(block.id), toolset);
						return { ...block, name: toolset.member(block.name), toolset_name: toolset.name };
					}
					if (block.type === "tool_result") {
						const toolset = calls.get(String(block.tool_use_id));
						if (toolset === undefined) return block;
						const details = toolset.name === "browser" ? browserStates.get(String(block.tool_use_id)) : undefined;
						if (details === undefined || block.is_error === true) return { ...block, toolset_name: toolset.name };
						return { ...block, toolset_name: toolset.name, content: withBrowserState(block.content, details) };
					}
					return block;
				});
				return { ...message, content };
			})
		: payload.messages;

	const result: Json = { ...payload, tools, messages };
	if (Array.isArray(payload.betas)) {
		const betas = payload.betas.filter((beta) => beta !== FINE_GRAINED_TOOL_STREAMING);
		if (betas.length > 0) result.betas = betas;
		else delete result.betas;
	}
	return result;
}

/** The toolset and member a `tool_addition` or `tool_removal` block names, if it names a member. */
function toolChangeMember(block: unknown): { toolset: Toolset; member: string } | undefined {
	if (!isObject(block) || !isObject(block.tool)) return undefined;
	let name: unknown;
	if (block.type === "tool_addition" && isObject(block.tool.definition) && block.tool.definition.type === undefined) {
		name = block.tool.definition.name;
	} else if (block.type === "tool_removal") {
		name = block.tool.name;
	}
	if (typeof name !== "string") return undefined;
	for (const toolset of TOOLSETS) {
		const member = toolset.member(name);
		if (member !== undefined) return { toolset, member };
	}
	return undefined;
}

/**
 * Takes the `tool_addition` and `tool_removal` blocks of toolset members out of `messages`, in order, adding members to
 * and removing them from `offered`. A message left with no content is dropped; a cache breakpoint on a dropped block
 * moves to the block before it.
 */
function hoistToolChanges(
	messages: unknown,
	offered: Map<Toolset, Set<string>>,
): { messages: unknown; changed: boolean } {
	if (!Array.isArray(messages)) return { messages, changed: false };
	let changed = false;
	const result: unknown[] = [];
	for (const message of messages) {
		if (!isObject(message) || !Array.isArray(message.content) || !message.content.some(toolChangeMember)) {
			result.push(message);
			continue;
		}
		changed = true;
		const content: unknown[] = [];
		for (const block of message.content) {
			const change = toolChangeMember(block);
			if (change === undefined) {
				content.push(block);
				continue;
			}
			const { toolset, member } = change;
			if ((block as Json).type === "tool_addition") {
				if (!offered.has(toolset)) offered.set(toolset, new Set());
				offered.get(toolset)?.add(member);
			} else {
				offered.get(toolset)?.delete(member);
				if (offered.get(toolset)?.size === 0) offered.delete(toolset);
			}
			const cacheControl = (block as Json).cache_control;
			const last = content.at(-1);
			if (cacheControl !== undefined && isObject(last)) {
				content[content.length - 1] = { ...last, cache_control: cacheControl };
			}
		}
		if (content.length > 0) result.push({ ...message, content });
	}
	return { messages: result, changed };
}

function withBrowserState(content: unknown, details: BrowserResultDetails): unknown[] {
	const state = { type: "browser_state", ...details.browserState };
	if (details.stateOnly) return [state];
	// pi-ai sends a text-only result as one string.
	if (typeof content === "string") return content === "" ? [state] : [{ type: "text", text: content }, state];
	return [...(Array.isArray(content) ? content : []), state];
}

/** Renames a browser member call in Claude's response to its gbot tool name, before pi-ai reads it. */
function renameBrowserCall(event: unknown): void {
	if (!isObject(event) || event.type !== "content_block_start" || !isObject(event.content_block)) return;
	const block = event.content_block;
	if (block.type === "tool_use" && block.toolset_name === "browser" && typeof block.name === "string") {
		block.name = `${BROWSER_TOOL_PREFIX}${block.name}`;
	}
}

/** The `browser_state` details of browser results in a pi-ai context, by tool call ID. */
function browserStatesIn(context: unknown): Map<string, BrowserResultDetails> {
	const states = new Map<string, BrowserResultDetails>();
	const messages = isObject(context) && Array.isArray(context.messages) ? context.messages : [];
	for (const message of messages) {
		if (!isObject(message) || message.role !== "toolResult" || !isObject(message.details)) continue;
		if (isObject(message.details.browserState) && typeof message.toolCallId === "string") {
			states.set(message.toolCallId, message.details as unknown as BrowserResultDetails);
		}
	}
	return states;
}

type StreamMethod = "stream" | "streamSimple" | "complete" | "completeSimple";
const STREAM_METHODS: ReadonlySet<string> = new Set<StreamMethod>([
	"stream",
	"streamSimple",
	"complete",
	"completeSimple",
]);
type OnPayload = (payload: unknown, model: unknown) => unknown;
type OnEvent = (event: unknown, model: never) => void | Promise<void>;
const bridged = new WeakSet<object>();

/**
 * `models`, speaking Claude's client toolsets on every Anthropic Messages request. pi-ai (1.7.0 too) sends only plain tools,
 * so before each request is sent, after any `onPayload` the caller gave, it goes through `toClientToolsetRequest()`.
 * And since pi-ai ignores `toolset_name` in the response, each browser member call is renamed to its gbot tool name
 * (`browser_<member>`) as pi-ai reads it. Requests without members, and other providers, are unchanged. Applying it
 * twice changes nothing. `AgentHost.open()` applies it to the models it is given.
 */
export function withClientToolsets<M extends Models>(models: M): M {
	if (bridged.has(models)) return models;
	const proxy = new Proxy(models, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			if (typeof property !== "string" || !STREAM_METHODS.has(property)) return value.bind(target);
			return (
				model: { api?: string },
				context: unknown,
				options?: { onPayload?: OnPayload; onProviderStreamEvent?: OnEvent },
			) => {
				if (model.api !== "anthropic-messages") return value.call(target, model, context, options);
				const states = browserStatesIn(context);
				const previousPayload = options?.onPayload;
				const onPayload: OnPayload = async (payload, payloadModel) => {
					const replaced =
						previousPayload === undefined ? undefined : await previousPayload(payload, payloadModel);
					return toClientToolsetRequest(replaced ?? payload, states) ?? replaced;
				};
				const previousEvent = options?.onProviderStreamEvent;
				// pi-ai documents these events as read-only, but reads the same object after this hook returns; with
				// pi-ai pinned, a test against the real adapter checks that the rename still lands.
				const onProviderStreamEvent: OnEvent = async (event, eventModel) => {
					renameBrowserCall(event);
					await previousEvent?.(event, eventModel);
				};
				return value.call(target, model, context, { ...options, onPayload, onProviderStreamEvent });
			};
		},
	});
	bridged.add(proxy);
	return proxy;
}
