// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type {
	AnyModel,
	AssistantMessage,
	AssistantMessageEventStream,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { defineExtension, GenerationTask, type HookApi, hook, LiveDoc } from "@earendil-works/pi-durable";
import type { ModelPolicy } from "./model-policy.ts";

type Journal = Pick<HookApi, "now" | "memo"> & { taskId: HookApi["taskId"] | string };
type Job = "reviewer" | "compaction" | "feedbackJudge";
type Complete = Models["completeSimple"];
export type JobCompletion = (job: Job, api: Journal, context: Context) => Complete;
export function routeJobs(base: Models, policy?: ModelPolicy, overBudget?: () => boolean): JobCompletion | undefined {
	if (!policy) return;
	const dispatch = createDispatch(base, policy, overBudget);
	return (job, api, context) =>
		(model, transcript, options = {}) =>
			dispatch({ job, api, context, blocked: false }, model, transcript, options);
}
type Request = { api: Journal; job?: Job; helper?: boolean; context: Context; routine?: string; blocked: boolean };

function failure(model: AnyModel, reason: string): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [],
		stopReason: "error",
		errorMessage: reason,
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	} as AssistantMessage;
}

// pi-durable 1.7 copies the message array but preserves its elements. Give each
// request its own object identity without putting routing data in the prompt.
export function generationRouting(base: Models, policy: ModelPolicy, overBudget?: () => boolean) {
	const pending = new WeakMap<object, Request>();
	const dispatch = createDispatch(base, policy, overBudget);
	const extension = defineExtension({
		name: "gbot.generation-routing",
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async ({ messages }, api, context) => {
					const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
					const first = run?.first && (await api.entry(run.first, context));
					const data =
						first?.kind === "gbot.routine" ? (first.data as { name?: string; source?: string }) : undefined;
					const routine = data?.source === "config" ? data.name : undefined;
					const last = messages.at(-1);
					if (!last) throw new Error("Missing generation context");
					const marker = { ...last };
					let blocked = false;
					if (policy.routines && run && run.inputs.length > 1) {
						if (!run.first) blocked = true;
						else {
							let cursor: Parameters<HookApi["entries"]>[2];
							do {
								const page = await api.entries(
									{ minEntryId: run.first, order: "ascending" },
									128,
									cursor,
									context,
								);
								blocked = page.items.some((item) => item.kind === "gbot.routine");
								cursor = page.next;
							} while (!blocked && cursor !== undefined);
						}
					}
					pending.set(marker, {
						api,
						context,
						routine,
						helper: first?.kind === "gbot.helper-input",
						blocked,
					});
					return { messages: [...messages.slice(0, -1), marker] };
				},
			}),
		],
	});
	const streamSimple: Models["streamSimple"] = (model, transcript, options = {}) => {
		const last = transcript.messages.at(-1);
		const request = last && pending.get(last);
		const out = createAssistantMessageEventStream();
		if (!request) {
			out.end(failure(model, "Missing durable routing context"));
			return out;
		}
		void dispatch(request, model, transcript, options, out).then(
			(message) => out.end(message),
			() => out.end(failure(model, "Routing interrupted. Reconcile before resubmitting.")),
		);
		return out;
	};
	const models = new Proxy(base, {
		get(target, key) {
			if (key === "streamSimple") return streamSimple;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { extension, models };
}
function createDispatch(base: Models, policy: ModelPolicy, overBudget?: () => boolean) {
	const version = createHash("sha256").update(JSON.stringify(policy)).digest("hex");
	return async function dispatch(
		{ api, context, routine, blocked, job, helper }: Request,
		model: AnyModel,
		transcript: Parameters<Models["streamSimple"]>[1],
		options: SimpleStreamOptions,
		out?: AssistantMessageEventStream,
	) {
		if (blocked) return failure(model, "Cannot combine inputs with separate routine routes");
		const route = routine && Object.hasOwn(policy.routines ?? {}, routine) ? policy.routines?.[routine] : undefined;
		const roleName = job ?? (helper ? "helpers" : "primary");
		const spec = policy.routes[roleName] ?? policy.routes.primary;
		const primary = policy.catalog[spec.order[0]!]!;
		const same = primary.provider === model.provider && primary.modelId === model.id;
		const order = route?.order ?? (same ? spec.order : undefined);
		const candidates = order?.map((alias) => {
			const { provider, modelId } = policy.catalog[alias]!;
			return { provider, modelId };
		}) ?? [{ provider: model.provider, modelId: model.id }];
		const role = routine ? `routine/${routine}` : same ? roleName : "override";
		const decision = { id: String(api.taskId), version, role, candidates };
		const plan = await api.memo("gbot.route", { ...decision, started: api.now() }, context);
		if (
			plan.version !== version ||
			plan.role !== role ||
			JSON.stringify(plan.candidates) !== JSON.stringify(candidates)
		)
			return failure(model, "Route changed. Review authorization before resubmitting.");
		for (const [index, ref] of plan.candidates.entries()) {
			const key = `gbot.route.${index + 1}`;
			const previous = await api.memo(`${key}.result`, context);
			if (previous !== undefined) {
				if (typeof previous === "object" && previous !== null && "advance" in previous && previous.advance === true)
					continue;
				return failure(model, "Previous attempt already settled. Reconcile before resubmitting.");
			}
			const selected = base.getModel(ref.provider, ref.modelId);
			if (!selected) return failure(model, "Route authorization withdrawn");
			if (index && overBudget?.()) return failure(selected, "Daily budget exhausted");
			const nonce = randomUUID();
			const claim = await api.memo(key, { nonce, attempt: index + 1, ...ref, started: api.now() }, context);
			if (claim.nonce !== nonce)
				return failure(selected, "Unresolved provider attempt. Reconcile before resubmitting.");
			const remaining = Math.min(
				policy.timeoutMs ?? 120000,
				(policy.timeoutMs ?? 120000) - (api.now() - plan.started),
			);
			if (remaining <= 0 || options.signal?.aborted) return failure(selected, "Route expired or cancelled");
			const timeout = AbortSignal.timeout(remaining);
			const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
			let status = 0;
			let output = false;
			let message: AssistantMessage;
			let connection = false;
			try {
				const events = base.streamSimple(selected, transcript, {
					...options,
					signal,
					maxRetries: 0,
					onResponse: async (response, actual) => {
						status = response.status;
						await options.onResponse?.(response, actual);
					},
				});
				for await (const event of events) {
					if (event.type === "done" || event.type === "error") break;
					if (event.type !== "start" || event.partial.content.length) output = true;
					out?.push(event);
				}
				message = await events.result();
			} catch (error) {
				connection =
					!status &&
					error instanceof Error &&
					"code" in error &&
					["ECONNREFUSED", "ENETUNREACH", "EAI_AGAIN"].includes(String(error.code));
				message = failure(selected, "Provider connection failed");
			}
			const advance =
				index + 1 < candidates.length &&
				message.stopReason === "error" &&
				!signal.aborted &&
				!output &&
				!message.content.length &&
				!message.usage.totalTokens &&
				!message.usage.cost.total &&
				!message.responseId &&
				!message.deferred &&
				(status === 429 || status === 503 || connection);
			await api.memo(
				`${key}.result`,
				{
					advance,
					status,
					connection,
					output,
					reason: message.stopReason,
					provider: message.provider,
					model: message.responseModel ?? message.model,
					tokens: message.usage.totalTokens,
					cost: message.usage.cost.totalFromProvider
						? "actual"
						: message.usage.cost.total
							? "estimated"
							: "unknown",
					usd: message.usage.cost.totalFromProvider || message.usage.cost.total ? message.usage.cost.total : null,
					elapsedMs: api.now() - claim.started,
				},
				context,
			);
			if (signal.aborted) return failure(selected, "Route expired or cancelled");
			if (!advance) return message;
		}
		return failure(model, "No remaining candidate");
	};
}
