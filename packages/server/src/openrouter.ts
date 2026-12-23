// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// OpenRouter with routing: the built-in `openrouter` provider, and named copies of it under the config's `providers`
// that send OpenRouter's routing settings with every request (zero data retention, provider order or sort, price caps,
// the Auto Router's model list, fallback models). Every copy also takes OpenRouter's routing variants (`:nitro`,
// `:floor`, `:exacto`) and prices a request by the model that answered it, so a router such as `openrouter/auto`
// counts against the budget. See "OpenRouter routing" in docs/PROGRAMMERS_MANUAL.md.
import type {
	AnyModel,
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Model,
	OpenRouterRouting,
} from "@earendil-works/pi-ai";
import { calculateCost, type Provider } from "@earendil-works/pi-ai/models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

import { Type } from "typebox";
import { Value } from "typebox/value";

const label = Type.String({ pattern: "^\\S+$" });
const strings = Type.Array(label, { minItems: 1 });
const metric = Type.Number({ minimum: 0 });
const optional = Type.Optional;
const strict = { additionalProperties: false };
const threshold = Type.Union([
	metric,
	Type.Object({ p50: optional(metric), p75: optional(metric), p90: optional(metric), p99: optional(metric) }, strict),
]);
const price = optional(Type.Union([metric, Type.String({ pattern: "^[0-9]+([.][0-9]+)?$" })]));
const sortBy = Type.Union([Type.Literal("price"), Type.Literal("throughput"), Type.Literal("latency")]);
const routingSchema = Type.Object(
	{
		zdr: optional(Type.Boolean()),
		require_parameters: optional(Type.Boolean()),
		allow_fallbacks: optional(Type.Boolean()),
		enforce_distillable_text: optional(Type.Boolean()),
		data_collection: optional(Type.Union([Type.Literal("deny"), Type.Literal("allow")])),
		only: optional(strings),
		order: optional(strings),
		ignore: optional(Type.Array(label)),
		quantizations: optional(strings),
		sort: optional(
			Type.Union([
				sortBy,
				Type.Object({ by: sortBy, partition: optional(Type.Union([Type.Literal("model"), Type.Null()])) }, strict),
			]),
		),
		max_price: optional(
			Type.Object({ prompt: price, completion: price, image: price, audio: price, request: price }, strict),
		),
		preferred_min_throughput: optional(threshold),
		preferred_max_latency: optional(threshold),
	},
	strict,
);

/** The cost bands of OpenRouter's Auto Router, cheapest first. */
export const AUTO_ROUTER_COST_TIERS = Object.freeze(["low", "medium", "high", "xhigh", "max"] as const);

/** OpenRouter's routing variants: a suffix on any model ID that changes which provider serves it. */
export const OPENROUTER_VARIANTS = Object.freeze({
	nitro: "the fastest provider",
	floor: "the cheapest provider",
	exacto: "the providers best at tool calls",
} as const);

/** Settings of OpenRouter's Auto Router (`openrouter/auto`), sent as its plugin. */
export interface AutoRouterSettings {
	/** The models it may pick, as patterns: `google/*`, `openai/gpt-6*`, `anthropic/claude-haiku-5.5`. */
	readonly allowedModels?: readonly string[];
	/** Models it must not pick, same patterns, applied after `allowedModels`. */
	readonly excludedModels?: readonly string[];
	/** The price band it picks from. OpenRouter's default is close to `low`. */
	readonly costTier?: (typeof AUTO_ROUTER_COST_TIERS)[number];
}

/** What a request through OpenRouter carries besides the model. */
export interface OpenRouterSettings {
	/**
	 * OpenRouter's provider routing, sent as the request's `provider` object: `zdr: true` (only endpoints that keep
	 * no data), `data_collection: "deny"`, `sort: "throughput"`, `only`, `ignore`, `order`, `max_price` and the rest.
	 * A setting on the OpenRouter account or key can make this stricter, never looser.
	 */
	readonly routing?: OpenRouterRouting;
	/** The Auto Router's settings, for `openrouter/auto` and `openrouter/auto-beta`. */
	readonly autoRouter?: AutoRouterSettings;
	/** Models to try, in order, when the chosen one fails or is refused: OpenRouter's `models` list. */
	readonly fallbacks?: readonly string[];
	/** Another OpenRouter address, such as `https://eu.openrouter.ai/api/v1` (in-region routing). */
	readonly baseUrl?: string;
}

/** A `providers` entry that is OpenRouter with settings, named by its key: `openrouter-zdr/google/gemini-3.7-flash`. */
export interface OpenRouterProviderSettings {
	readonly openrouter: OpenRouterSettings;
	/** A display name. Default: the provider's key. */
	readonly name?: string;
}

/** Reject OpenRouter settings that would not work, with a message naming the field. */
export function validateOpenRouter(settings: OpenRouterSettings, at: string): void {
	if (
		!Value.Check(
			Type.Object(
				{
					routing: optional(routingSchema),
					autoRouter: optional(
						Type.Object(
							{
								allowedModels: optional(strings),
								excludedModels: optional(Type.Array(label)),
								costTier: optional(label),
							},
							strict,
						),
					),
					fallbacks: optional(Type.Array(label)),
					baseUrl: optional(label),
				},
				strict,
			),
			settings,
		)
	)
		throw new TypeError(`${at}: invalid OpenRouter settings, routing or model list`);
	const { autoRouter, fallbacks, baseUrl } = settings;
	if (autoRouter) {
		if (autoRouter.costTier !== undefined && !AUTO_ROUTER_COST_TIERS.includes(autoRouter.costTier)) {
			throw new TypeError(`${at}.autoRouter.costTier must be one of ${AUTO_ROUTER_COST_TIERS.join(", ")}`);
		}
	}
	for (const id of fallbacks ?? []) {
		const base = baseModelId(id);
		if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(base) || base.startsWith("openrouter/") || !permitted(base, autoRouter))
			throw new TypeError(`${at}.fallbacks: disallowed model ${id}`);
	}
	if (baseUrl !== undefined && (typeof baseUrl !== "string" || !/^https?:\/\//.test(baseUrl))) {
		throw new TypeError(`${at}.baseUrl must be an http(s) URL, such as https://eu.openrouter.ai/api/v1`);
	}
}

// Match literal model IDs and "*" wildcards without treating dots or other characters as regex syntax.
function permitted(id: string, policy?: AutoRouterSettings) {
	const matches = (pattern: string) => {
		let offset = 0;
		const parts = pattern.split("*");
		if (parts.length === 1) return id === pattern;
		const first = parts.shift() ?? "";
		const last = parts.pop() ?? "";
		if (!id.startsWith(first) || !id.endsWith(last)) return false;
		offset = first.length;
		for (const part of parts) {
			const next = id.indexOf(part, offset);
			if (next < 0) return false;
			offset = next + part.length;
		}
		return offset <= id.length - last.length;
	};
	return (!policy?.allowedModels || policy.allowedModels.some(matches)) && !policy?.excludedModels?.some(matches);
}

/** The model ID without its routing variants: `openai/gpt-6-luna:nitro` -> `openai/gpt-6-luna`. */
export function baseModelId(id: string): string {
	let base = id;
	for (;;) {
		const colon = base.lastIndexOf(":");
		const suffix = colon < 0 ? "" : base.slice(colon + 1);
		if (!Object.hasOwn(OPENROUTER_VARIANTS, suffix)) return base;
		base = base.slice(0, colon);
	}
}

// pi-ai 1.7.0 predates this model. Prefer its native entry when the SDK catches up.
// Snapshot of openrouter.ai/api/v1/models, 2026-12-23. Prices are USD per million tokens.
// No separate cache prices were published, so estimate cached input at the input rate.
const qwen4: Model<"openai-completions"> = {
	type: "chat",
	id: "qwen/qwen4-35b-a3b",
	name: "Qwen: Qwen4 35B A3B",
	api: "openai-completions",
	baseUrl: "https://openrouter.ai/api/v1",
	provider: "openrouter",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0.02, output: 0.15, cacheRead: 0.02, cacheWrite: 0.02 },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
	compat: { thinkingFormat: "openrouter", supportsStrictMode: true, sendSessionAffinityHeaders: true },
};

/**
 * OpenRouter as a pi-ai provider under `id`, with `settings` sent on every request. With no settings it is the plain
 * `openrouter` provider, plus routing variants and pricing by the model that answered.
 */
export function openRouterProvider(id = "openrouter", settings: OpenRouterSettings = {}): Provider {
	validateOpenRouter(settings, id);
	const base = openrouterProvider() as unknown as Provider;
	const baseUrl = settings.baseUrl?.replace(/\/+$/, "");
	const catalog = [...base.getModels()];
	if (!catalog.some((model) => model.id === qwen4.id)) catalog.push(qwen4);
	const byId = new Map(catalog.map((model) => [model.id, model]));
	const models: Model<Api>[] = [];
	for (const model of catalog) {
		const own = { ...model, provider: id, ...(baseUrl === undefined ? {} : { baseUrl }) };
		models.push(own);
		// Routers pick a model per request, and variants of a variant add nothing.
		if (model.id.startsWith("openrouter/") || model.id.startsWith("~") || model.id.includes(":")) continue;
		for (const [variant, what] of Object.entries(OPENROUTER_VARIANTS)) {
			models.push({ ...own, id: `${model.id}:${variant}`, name: `${model.name} (${what})` });
		}
	}

	const payload =
		(model: Model<Api>, outer?: (payload: unknown, model: Model<Api>) => unknown) =>
		async (sent: unknown, sentModel: Model<Api>) => {
			const replaced = await outer?.(sent, sentModel);
			const body = (replaced ?? sent) as Record<string, unknown>;
			if (body === null || typeof body !== "object") throw new TypeError("Invalid OpenRouter payload");
			if (settings.autoRouter) {
				if (body.model !== model.id || body.models !== undefined)
					throw new TypeError("Cannot override a restricted model list");
			}
			if (settings.routing !== undefined) {
				const before = typeof body.provider === "object" && body.provider !== null ? body.provider : {};
				body.provider = { ...before, ...settings.routing };
			}
			const router = baseModelId(model.id);
			if (settings.autoRouter !== undefined && (router === "openrouter/auto" || router === "openrouter/auto-beta")) {
				const { allowedModels, excludedModels, costTier } = settings.autoRouter;
				const plugins = Array.isArray(body.plugins) ? body.plugins : [];
				body.plugins = [
					...plugins.filter((p) => p?.id !== "auto-router" && p?.id !== "auto-beta-router"),
					{
						id: router === "openrouter/auto" ? "auto-router" : "auto-beta-router",
						...(allowedModels === undefined ? {} : { allowed_models: allowedModels }),
						...(excludedModels === undefined ? {} : { excluded_models: excludedModels }),
						...(costTier === undefined ? {} : { cost_tier: costTier }),
					},
				];
			}
			if (settings.fallbacks !== undefined && settings.fallbacks.length > 0) {
				body.models = [model.id, ...settings.fallbacks.filter((each) => each !== model.id)];
			}
			return body;
		};

	return {
		id,
		name: id === "openrouter" ? base.name : id,
		baseUrl: baseUrl ?? base.baseUrl,
		...(base.headers === undefined ? {} : { headers: base.headers }),
		auth: base.auth,
		getModels: () => models,
		stream: (model, context, options) =>
			priced(
				base.stream({ ...model, provider: "openrouter" }, context, {
					...options,
					onPayload: payload(model, options?.onPayload as never),
				} as typeof options),
				model,
				byId,
			),
		streamSimple: (model, context, options) =>
			priced(
				base.streamSimple({ ...model, provider: "openrouter" }, context, {
					...options,
					onPayload: payload(model, options?.onPayload as never),
				}),
				model,
				byId,
			),
	};
}

/**
 * The stream, with the final message priced by the model that answered when OpenRouter names one other than the
 * model asked for: a router (`openrouter/auto`, catalog price 0) or a fallback.
 */
function priced(
	inner: AssistantMessageEventStream,
	asked: Model<Api>,
	byId: ReadonlyMap<string, AnyModel>,
): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	void (async () => {
		try {
			for await (const event of inner) {
				if ("partial" in event) event.partial.provider = asked.provider;
				if (event.type === "error") event.error.provider = asked.provider;
				if (event.type === "done") reprice(event.message, asked, byId);
				out.push(event);
			}
			out.end();
		} catch (error) {
			out.end(failed(asked, error));
		}
	})();
	return out;
}

export function reprice(message: AssistantMessage, asked: Model<Api>, byId: ReadonlyMap<string, AnyModel>): void {
	message.provider = asked.provider;
	const { usage } = message;
	const answered = baseModelId(message.responseModel ?? asked.id);
	const model = byId.get(answered);
	const reported = usage.cost.totalFromProvider === true;
	const known =
		model !== undefined &&
		!answered.startsWith("openrouter/auto") &&
		!answered.startsWith("~") &&
		usage.totalTokens > 0;
	const estimate = known ? calculateCost(model, { ...usage, cost: { ...usage.cost } }) : undefined;
	if (!reported && estimate) usage.cost = estimate;
	Object.assign(usage.cost, {
		source: reported ? "provider" : estimate ? "catalog" : "unknown",
		estimatedUsd: estimate?.total,
	});
	if (!reported && !estimate)
		process.emitWarning(`Unknown OpenRouter cost for ${answered}. Budget totals are incomplete.`, {
			code: "GBOT_UNKNOWN_COST",
		});
}

function failed(model: Model<Api>, error: unknown): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	} as AssistantMessage;
}
