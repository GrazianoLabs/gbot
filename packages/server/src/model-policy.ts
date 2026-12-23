// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { AgentConfig } from "./config.ts";
import { JOBS, type Job } from "./jobs.ts";
import { isOpenRouterSettings, type ProviderSettings } from "./providers.ts";

/** Deployment-curated inventory. Weight provenance and tool support must be verified by the operator. */
export interface ModelCandidate extends ModelRef {
	readonly openWeights?: boolean;
	readonly tools?: boolean;
}
export interface ModelRoute {
	readonly order: readonly string[];
	readonly images?: boolean;
	readonly tools?: boolean;
	readonly minContext?: number;
}
export interface ModelPolicy {
	readonly routines?: Readonly<Record<string, ModelRoute>>;
	readonly timeoutMs?: number;
	readonly catalog: Readonly<Record<string, ModelCandidate>>;
	readonly openWeightsOnly?: boolean;
	readonly requireZdr?: boolean;
	readonly localOnly?: boolean;
	readonly localProviders?: readonly string[];
	readonly routes: Readonly<Partial<Record<Job, ModelRoute>> & { primary: ModelRoute }>;
}

const key = (ref: ModelRef) => JSON.stringify([ref.provider, ref.modelId]);
const refOf = ({ provider, modelId }: ModelRef): ModelRef => ({ provider, modelId });

/** Resolve ordered candidates. Validate each candidate before the host opens. */
export function compilePolicy(entry: AgentConfig, providers: ProviderSettings = {}, models?: Models) {
	const policy = entry.modelPolicy;
	if (policy === undefined) return { entry, refs: [] as ModelRef[] };
	const error = (detail: string) => new TypeError(`agent ${entry.agent.name} modelPolicy: ${detail}`);
	if (!policy?.routes?.primary || !policy.catalog) throw error("catalog and primary route required");
	for (const field of Object.keys(policy))
		if (
			![
				"catalog",
				"routes",
				"routines",
				"timeoutMs",
				"openWeightsOnly",
				"localOnly",
				"localProviders",
				"requireZdr",
			].includes(field)
		)
			throw error(`unknown field ${field}`);
	const roles = new Set<string>(["primary", ...JOBS]);
	const refs: ModelRef[] = [];
	const allowed = new Set<string>();
	const jobs: Partial<Record<Job, ModelRef>> = {};
	if (entry.model || entry.models) throw error("choose routes or legacy model/models");
	for (const field of Object.keys(policy.routes)) if (!roles.has(field)) throw error(`unknown job ${field}`);
	for (const field of ["openWeightsOnly", "localOnly", "requireZdr"] as const) {
		if (policy[field] !== undefined && typeof policy[field] !== "boolean") throw error(field);
	}
	if (policy.localProviders !== undefined && !Array.isArray(policy.localProviders))
		throw error("localProviders must be a list");
	const desktop = entry.agent.extensions?.some((e) => e.tools?.some((t) => t.name === "left_click"));
	function route(role: string, spec: ModelRoute): ModelRef {
		if (!Array.isArray(spec?.order) || !spec.order.length) throw error(`empty route ${role}`);
		if (spec.minContext !== undefined && (!Number.isSafeInteger(spec.minContext) || spec.minContext < 1))
			throw error("invalid minContext");
		for (const field of Object.keys(spec))
			if (!["order", "tools", "images", "minContext"].includes(field)) throw error(`unknown route field ${field}`);
		for (const field of ["tools", "images"] as const)
			if (spec[field] !== undefined && typeof spec[field] !== "boolean") throw error(field);
		const seen = new Set<string>();
		const candidates = spec.order.map((alias) => {
			if (typeof alias !== "string" || !Object.hasOwn(policy!.catalog, alias)) throw error(`unknown alias ${alias}`);
			const item = policy!.catalog[alias];
			if (
				!item ||
				typeof item.provider !== "string" ||
				!item.provider ||
				typeof item.modelId !== "string" ||
				!item.modelId
			)
				throw error(`invalid alias ${alias}`);
			const id = key(item);
			if (seen.has(id)) throw error(`duplicate candidate ${alias}`);
			seen.add(id);
			const provider = providers[item.provider];
			const router = provider && isOpenRouterSettings(provider) ? provider.openrouter : undefined;
			const local = policy!.localProviders?.includes(item.provider) && provider && !isOpenRouterSettings(provider);
			if (policy!.localOnly && !local) throw error(`${alias} is not local`);
			if (policy!.openWeightsOnly && item.openWeights !== true) throw error(`${alias} lacks open-weight approval`);
			if (
				!local &&
				policy!.requireZdr &&
				(router?.routing?.zdr !== true || router.routing.data_collection !== "deny")
			)
				throw error(`${alias} lacks ZDR`);
			if (router?.fallbacks?.length || item.modelId.startsWith("openrouter/") || item.modelId.startsWith("~"))
				throw error(`${alias} requires a concrete model without provider fallbacks`);
			if (spec.tools && item.tools !== true) throw error(`${alias} lacks tool support`);
			if (models) {
				const model = models.getModel(item.provider, item.modelId);
				if (!model) throw error(`unavailable model ${alias}`);
				if (
					(spec.images || ((role === "primary" || role.startsWith("routine/")) && desktop)) &&
					!model.input.includes("image")
				)
					throw error(`${alias} lacks image input`);
				if (model.contextWindow < (spec.minContext ?? 0)) throw error(`${alias} has insufficient context`);
			}
			if (!allowed.has(id)) refs.push(refOf(item));
			allowed.add(id);
			return refOf(item);
		});
		return candidates[0]!;
	}
	const primary = route("primary", policy.routes.primary);
	if (
		policy.timeoutMs !== undefined &&
		(!Number.isSafeInteger(policy.timeoutMs) || policy.timeoutMs < 1 || policy.timeoutMs > 2147483647)
	)
		throw error("invalid timeoutMs");
	if (
		policy.routines !== undefined &&
		(!policy.routines || typeof policy.routines !== "object" || Array.isArray(policy.routines))
	)
		throw error("invalid routines");
	for (const [name, spec] of Object.entries(policy.routines ?? {})) {
		if (!entry.routines?.some((r) => r.name === name)) throw error(`unknown routine ${name}`);
		route(`routine/${name}`, spec);
	}
	if (
		entry.compaction &&
		entry.compaction.model === null &&
		policy.routes.compaction &&
		policy.routes.compaction.order[0] !== policy.routes.primary.order[0]
	)
		throw error("conflicting compaction override");
	for (const job of JOBS) jobs[job] = policy.routes[job] ? route(job, policy.routes[job]!) : primary;
	for (const [role, override] of [
		["reviewer", entry.review === false ? undefined : entry.review?.model],
		["compaction", entry.compaction === false ? undefined : entry.compaction?.model],
		["feedbackJudge", entry.feedback === false ? undefined : entry.feedback?.judge?.model],
	] as const)
		if (override && key(override) !== key(jobs[role]!)) throw error(`conflicting ${role} override`);
	if (entry.helpers)
		for (const profile of Object.values(entry.helpers.profiles ?? {})) {
			if (profile.model && !allowed.has(key(profile.model))) throw error("helper outside approved routes");
		}
	return { entry: { ...entry, model: primary, models: jobs }, refs };
}

const requests = new Set([
	"stream",
	"streamSimple",
	"complete",
	"completeSimple",
	"streamDeferred",
	"fetchDeferred",
	"cancelDeferred",
	"generateImages",
	"classify",
]);
/** Scope a shared catalog to this agent, including restored definitions and runtime overrides. */
export function scopedModels(models: Models, refs: readonly ModelRef[]): Models {
	if (!refs.length) return models;
	const allowed = new Set(refs.map(key));
	return new Proxy(models, {
		get(target, property) {
			const fn = Reflect.get(target, property, target);
			if (typeof fn !== "function") return fn;
			if (property === "getModel")
				return (provider: string, modelId: string) =>
					allowed.has(key({ provider, modelId })) ? target.getModel(provider, modelId) : undefined;
			if (typeof property !== "string" || !requests.has(property)) return fn.bind(target);
			return (model: { provider: string; id: string }, ...args: unknown[]) => {
				if (!allowed.has(key({ provider: model.provider, modelId: model.id })))
					throw new Error("Model outside approved routes");
				return fn.call(target, model, ...args);
			};
		},
	});
}
