import type { Models } from "@earendil-works/pi-ai/models";

/** The tool type of Claude's computer use toolset, the only form of computer use Claude Opus 5.5 accepts. */
export const COMPUTER_TOOLSET = "computer_toolset_20260801";

/** The toolset's member tools, as Claude names them in `tool_use` blocks. */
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

const MEMBERS: ReadonlySet<string> = new Set(COMPUTER_MEMBERS);
// pi-ai asks for this beta when a model lacks eager input streaming; the API rejects it next to a toolset.
const FINE_GRAINED_TOOL_STREAMING = "fine-grained-tool-streaming-2025-05-14";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Turn an Anthropic Messages request that offers the computer members as plain tools into one that uses the toolset:
 * the member definitions become one `computer_toolset_20260801` entry, and their `tool_use` and `tool_result` blocks
 * get `"toolset_name": "computer"`. Members the request doesn't offer are turned off in the entry's `configs`. Returns
 * `undefined`, meaning no change, when the request offers no member. Does not modify `payload`.
 */
export function toComputerToolsetRequest(payload: unknown): Json | undefined {
	if (!isObject(payload) || !Array.isArray(payload.tools)) return undefined;
	const offered = new Set<string>();
	let cacheControl: unknown;
	const tools: unknown[] = [];
	for (const tool of payload.tools) {
		if (isObject(tool) && tool.type === undefined && typeof tool.name === "string" && MEMBERS.has(tool.name)) {
			offered.add(tool.name);
			cacheControl ??= tool.cache_control;
		} else {
			tools.push(tool);
		}
	}
	if (offered.size === 0) return undefined;

	const configs: Record<string, { enabled: false }> = {};
	for (const member of COMPUTER_MEMBERS) if (!offered.has(member)) configs[member] = { enabled: false };
	tools.push({
		type: COMPUTER_TOOLSET,
		...(Object.keys(configs).length > 0 ? { configs } : {}),
		// pi-ai puts the cache breakpoint on the last tool, which the entry now is.
		...(cacheControl === undefined ? {} : { cache_control: cacheControl }),
	});

	const calls = new Set<string>();
	const messages = Array.isArray(payload.messages)
		? payload.messages.map((message) => {
				if (!isObject(message) || !Array.isArray(message.content)) return message;
				const content = message.content.map((block) => {
					if (!isObject(block)) return block;
					if (block.type === "tool_use" && typeof block.name === "string" && offered.has(block.name)) {
						calls.add(String(block.id));
						return { ...block, toolset_name: "computer" };
					}
					if (block.type === "tool_result" && calls.has(String(block.tool_use_id))) {
						return { ...block, toolset_name: "computer" };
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

type StreamMethod = "stream" | "streamSimple" | "complete" | "completeSimple";
const STREAM_METHODS: ReadonlySet<string> = new Set<StreamMethod>([
	"stream",
	"streamSimple",
	"complete",
	"completeSimple",
]);
type OnPayload = (payload: unknown, model: unknown) => unknown;
const bridged = new WeakSet<object>();

/**
 * `models`, with every Anthropic Messages request passed through `toComputerToolsetRequest()` before it is sent, after
 * any `onPayload` the caller gave. Requests without computer members, and other providers, are unchanged. Applying it
 * twice changes nothing. `AgentHost.open()` applies it to the models it is given, so agents with `ComputerUse` need
 * nothing more.
 */
export function withComputerToolset<M extends Models>(models: M): M {
	if (bridged.has(models)) return models;
	const proxy = new Proxy(models, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			if (typeof property !== "string" || !STREAM_METHODS.has(property)) return value.bind(target);
			return (model: { api?: string }, context: unknown, options?: { onPayload?: OnPayload }) => {
				if (model.api !== "anthropic-messages") return value.call(target, model, context, options);
				const previous = options?.onPayload;
				const onPayload: OnPayload = async (payload, payloadModel) => {
					const replaced = previous === undefined ? undefined : await previous(payload, payloadModel);
					return toComputerToolsetRequest(replaced ?? payload) ?? replaced;
				};
				return value.call(target, model, context, { ...options, onPayload });
			};
		},
	});
	bridged.add(proxy);
	return proxy;
}
