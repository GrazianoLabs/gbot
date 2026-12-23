// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Model providers: which ones gbot registers, OpenAI-compatible servers from the config (vLLM, Ollama, llama.cpp,
// LM Studio), and the check at start that every model the config names exists and has credentials. See "Model
// providers" in docs/PROGRAMMERS_MANUAL.md.
import type { Model, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider, type Models, type MutableModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { type OpenRouterProviderSettings, openRouterProvider, validateOpenRouter } from "./openrouter.ts";

/** The providers gbot registers by default and tests, with the environment variable that holds each one's key. */
export const TESTED_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({
	anthropic: "ANTHROPIC_API_KEY",
	openai: "OPENAI_API_KEY",
	xai: "XAI_API_KEY",
	openrouter: "OPENROUTER_API_KEY",
});

/** One model an OpenAI-compatible server serves. */
export interface CompatibleModelSettings {
	/** The model's name on the server, such as `qwen3:14b` for Ollama or the `--served-model-name` of vLLM. */
	readonly id: string;
	/** A display name. Default: the id. */
	readonly name?: string;
	/** Tokens the model takes in. Default 32768. Set it to what the server runs with, or compaction comes too late. */
	readonly contextWindow?: number;
	/** Tokens it may write in one answer. Default 8192. */
	readonly maxTokens?: number;
	/** Whether it reads images. Default false. */
	readonly images?: boolean;
	/** Whether it is a reasoning model. Default false. */
	readonly reasoning?: boolean;
	/** US dollars per million tokens, for the usage records and the budget. Default 0, as for your own hardware. */
	readonly costPerMTok?: { readonly input: number; readonly output: number };
	/**
	 * pi-ai's compatibility switches for this server. gbot's defaults suit vLLM, Ollama and llama.cpp: the system
	 * prompt goes as a `system` message, and no `reasoning_effort` is sent.
	 */
	readonly compat?: OpenAICompletionsCompat;
}

/** A server that speaks the OpenAI Chat Completions API, named by its key in the config's `providers`. */
export interface CompatibleProviderSettings {
	/** The API's base URL, ending in `/v1`, such as `http://192.168.1.50:11434/v1` for Ollama. */
	readonly baseUrl: string;
	/** The key the server wants, read from the environment. Leave it out for a server without one. */
	readonly apiKey?: string;
	/** A display name. Default: the provider's key. */
	readonly name?: string;
	readonly models: readonly CompatibleModelSettings[];
}

/**
 * The config's `providers`: OpenAI-compatible servers (`baseUrl` and `models`), and OpenRouter with routing settings
 * (`openrouter`) under a name of your own, such as `openrouter-zdr`.
 */
export type ProviderSettings = Readonly<Record<string, CompatibleProviderSettings | OpenRouterProviderSettings>>;

/** Whether a `providers` entry is OpenRouter with settings rather than a server of your own. */
export function isOpenRouterSettings(
	settings: CompatibleProviderSettings | OpenRouterProviderSettings,
): settings is OpenRouterProviderSettings {
	return typeof settings === "object" && settings !== null && "openrouter" in settings;
}

const ID = /^[a-z][a-z0-9-]*$/;

/** Reject `providers` entries that would not work, with a message naming the field. */
export function validateProviders(providers: ProviderSettings, where: string): void {
	if (providers === null || typeof providers !== "object")
		throw new TypeError(`${where}: \`providers\` must be an object`);
	for (const [id, settings] of Object.entries(providers)) {
		const at = `${where}: providers.${id}`;
		if (!ID.test(id)) throw new TypeError(`${at}: a provider's name is lower case letters, digits and dashes`);
		if (id in TESTED_PROVIDERS || id === "faux") {
			throw new TypeError(`${at}: ${id} is a built-in provider; give your server another name`);
		}
		if (isOpenRouterSettings(settings)) {
			validateOpenRouter(settings.openrouter, `${at}.openrouter`);
			continue;
		}
		if (typeof settings?.baseUrl !== "string" || !/^https?:\/\//.test(settings.baseUrl)) {
			throw new TypeError(`${at}.baseUrl must be an http(s) URL, such as http://127.0.0.1:11434/v1`);
		}
		if (settings.apiKey !== undefined && (typeof settings.apiKey !== "string" || settings.apiKey === "")) {
			throw new TypeError(`${at}.apiKey is empty: is its environment variable set?`);
		}
		if (!Array.isArray(settings.models) || settings.models.length === 0) {
			throw new TypeError(`${at}.models must list at least one model`);
		}
		const ids = new Set<string>();
		for (const model of settings.models) {
			if (typeof model?.id !== "string" || model.id === "")
				throw new TypeError(`${at}.models: every model needs an id`);
			if (ids.has(model.id)) throw new TypeError(`${at}.models: ${model.id} is listed twice`);
			ids.add(model.id);
			for (const field of ["contextWindow", "maxTokens"] as const) {
				const value = model[field];
				if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
					throw new TypeError(`${at}.models.${model.id}.${field} must be a whole number of tokens`);
				}
			}
		}
	}
}

/** A pi-ai provider for an OpenAI-compatible server. */
export function compatibleProvider(id: string, settings: CompatibleProviderSettings) {
	const baseUrl = settings.baseUrl.replace(/\/+$/, "");
	const models: Model<"openai-completions">[] = settings.models.map((model) => ({
		id: model.id,
		name: model.name ?? model.id,
		api: "openai-completions",
		provider: id,
		baseUrl,
		reasoning: model.reasoning ?? false,
		input: model.images === true ? ["text", "image"] : ["text"],
		cost: {
			input: model.costPerMTok?.input ?? 0,
			output: model.costPerMTok?.output ?? 0,
			cacheRead: 0,
			cacheWrite: 0,
		},
		contextWindow: model.contextWindow ?? 32_768,
		maxTokens: model.maxTokens ?? 8192,
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, ...model.compat },
	}));
	const key = settings.apiKey;
	return createProvider({
		id,
		name: settings.name ?? id,
		baseUrl,
		auth: {
			apiKey: {
				name: `${settings.name ?? id} API key`,
				// The OpenAI client wants some key; servers without one ignore it.
				resolve: async () => ({ auth: { apiKey: key ?? "none" } }),
			},
		},
		models,
		api: openAICompletionsApi(),
	});
}

/**
 * The models gbot runs on: Anthropic, OpenAI, Google and OpenRouter, each with its key from the environment
 * (`TESTED_PROVIDERS`), plus the config's OpenAI-compatible `providers`. A model reference to another pi-ai provider,
 * such as `mistral` or `groq`, registers that provider too, with a warning that gbot does not test it.
 */
export async function gbotModels(
	options: {
		readonly providers?: ProviderSettings;
		readonly refs?: readonly ModelRef[];
		readonly onLog?: (line: string) => void;
	} = {},
): Promise<MutableModels> {
	const models = createModels();
	models.setProvider(anthropicProvider());
	models.setProvider(openaiProvider());
	models.setProvider(xaiProvider());
	models.setProvider(openRouterProvider());
	for (const [id, settings] of Object.entries(options.providers ?? {})) {
		models.setProvider(
			isOpenRouterSettings(settings)
				? openRouterProvider(id, settings.openrouter)
				: compatibleProvider(id, settings),
		);
	}
	const missing = new Set(
		(options.refs ?? []).map((ref) => ref.provider).filter((provider) => models.getProvider(provider) === undefined),
	);
	if (missing.size > 0) {
		const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
		for (const provider of builtinProviders()) {
			if (!missing.has(provider.id)) continue;
			models.setProvider(provider);
			options.onLog?.(`provider ${provider.id} is not one gbot tests; it may still work`);
		}
	}
	return models;
}

/** Where a model is used, for error messages: `agent mail-assistant`, `compaction of agent x`. */
export interface ModelUse {
	readonly where: string;
	readonly ref: ModelRef;
}

/**
 * Check, before anything runs, that each model exists and its provider has credentials. Throws one error that lists
 * every problem, so a wrong model ID or a missing key fails at start rather than at the first message.
 */
export async function checkModels(models: Models, uses: readonly ModelUse[]): Promise<void> {
	const problems: string[] = [];
	const checked = new Map<string, string | undefined>();
	for (const { where, ref } of uses) {
		const name = `${ref.provider}/${ref.modelId}`;
		if (!checked.has(name)) checked.set(name, await problem(models, ref));
		const found = checked.get(name);
		if (found !== undefined) problems.push(`${where}: ${found}`);
	}
	if (problems.length > 0) throw new Error(problems.join("\n"));
}

async function problem(models: Models, ref: ModelRef): Promise<string | undefined> {
	const provider = models.getProvider(ref.provider);
	if (provider === undefined) {
		const known = models.getProviders().map((each) => each.id);
		return `no provider ${ref.provider}; known: ${known.join(", ")}, or add it under \`providers\``;
	}
	const model = models.getModel(ref.provider, ref.modelId);
	if (model === undefined) {
		const ids = models.getModels(ref.provider).map((each) => each.id);
		const near = ids.filter((id) => id.includes(ref.modelId) || ref.modelId.includes(id)).slice(0, 5);
		const listed = (near.length > 0 ? near : suggestions(ids, ref.modelId)).join(", ");
		return `${ref.provider} has no model ${ref.modelId}${listed === "" ? "" : `; try ${listed}`}`;
	}
	let auth: unknown;
	try {
		auth = await models.getAuth(model);
	} catch (error) {
		return `${ref.provider}: ${(error as Error).message}`;
	}
	if (auth === undefined) {
		const variable =
			TESTED_PROVIDERS[ref.provider] ??
			(provider.baseUrl?.includes("openrouter.ai") ? TESTED_PROVIDERS.openrouter : undefined);
		return `${ref.provider} has no API key${variable === undefined ? "" : `: set ${variable}`}`;
	}
	return undefined;
}

/** `provider/model` or a bare model ID (Anthropic), as `gbot eval --model` takes it. */
export function parseModelRef(text: string): ModelRef {
	const slash = text.indexOf("/");
	if (slash <= 0) return { provider: "anthropic", modelId: text };
	return { provider: text.slice(0, slash), modelId: text.slice(slash + 1) };
}

/**
 * Models to suggest for an unknown ID: those that share the longest start with it (such as `gpt-` for `gpt-9-mega`),
 * newest version first, so the list shows what is current.
 */
export function suggestions(ids: readonly string[], wanted: string, count = 8): string[] {
	const shared = (id: string) => {
		let n = 0;
		while (n < id.length && n < wanted.length && id[n] === wanted[n]) n++;
		return n;
	};
	const best = Math.max(0, ...ids.map(shared));
	const pool = best >= 3 ? ids.filter((id) => shared(id) === best) : [...ids];
	const version = (id: string) => Number(/\d+(?:\.\d+)?/.exec(id)?.[0] ?? -1);
	return pool.sort((a, b) => version(b) - version(a) || a.length - b.length || a.localeCompare(b)).slice(0, count);
}
