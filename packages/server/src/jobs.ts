// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The models of an agent's side jobs: helpers, compaction summaries, auto-review and the online feedback judge. Each
// runs on Claude Haiku 5.5 by default; the config's `models` map picks others, and a job whose Claude default has no
// key (an agent on OpenAI or on your own GPU) runs on the agent's own model. See "A model per job" in
// docs/PROGRAMMERS_MANUAL.md.
import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";
import { DEFAULT_SUMMARY_MODEL } from "./compaction.ts";
import { DEFAULT_ONLINE_JUDGE_MODEL } from "./feedback.ts";
import { DEFAULT_HELPER_MODEL } from "./helpers.ts";
import { DEFAULT_REVIEW_MODEL } from "./review.ts";

/** The jobs besides the agent's own turns that call a model. */
export type Job = "helpers" | "compaction" | "reviewer" | "feedbackJudge";

export const JOBS: readonly Job[] = Object.freeze(["helpers", "compaction", "reviewer", "feedbackJudge"]);

/** The config's `models`: a model per job. Jobs left out use their default. */
export type JobModels = Readonly<Partial<Record<Job, ModelRef>>>;

export const DEFAULT_JOB_MODELS: Readonly<Record<Job, ModelRef>> = Object.freeze({
	helpers: DEFAULT_HELPER_MODEL,
	compaction: DEFAULT_SUMMARY_MODEL,
	reviewer: DEFAULT_REVIEW_MODEL,
	feedbackJudge: DEFAULT_ONLINE_JUDGE_MODEL,
});

/**
 * The model each job runs on: the config's `models` entry, else the job's default when `models` has it and its key,
 * else the agent's own model. A job's own setting, such as `review.model`, still wins over all three.
 */
export async function resolveJobModels(
	models: Models,
	agentModel: ModelRef,
	configured: JobModels = {},
): Promise<Record<Job, ModelRef>> {
	const usable = new Map<string, boolean>();
	const result = {} as Record<Job, ModelRef>;
	for (const job of JOBS) {
		const chosen = configured[job];
		if (chosen !== undefined) {
			result[job] = chosen;
			continue;
		}
		const fallback = DEFAULT_JOB_MODELS[job];
		const key = `${fallback.provider}/${fallback.modelId}`;
		if (!usable.has(key)) usable.set(key, await available(models, fallback));
		result[job] = usable.get(key) ? fallback : agentModel;
	}
	return result;
}

async function available(models: Models, ref: ModelRef): Promise<boolean> {
	const model = models.getModel(ref.provider, ref.modelId);
	if (model === undefined) return false;
	try {
		return (await models.getAuth(model)) !== undefined;
	} catch {
		return false;
	}
}

/** Reject a `models` map with an unknown job or a malformed reference. */
export function validateJobModels(value: unknown, where: string): void {
	if (value === null || typeof value !== "object") throw new TypeError(`${where}: \`models\` must be an object`);
	for (const [job, ref] of Object.entries(value)) {
		if (!JOBS.includes(job as Job)) {
			throw new TypeError(`${where}: models.${job} is not a job; the jobs are ${JOBS.join(", ")}`);
		}
		const model = ref as Partial<ModelRef> | null;
		if (typeof model?.provider !== "string" || typeof model.modelId !== "string") {
			throw new TypeError(`${where}: models.${job} must be { provider, modelId }`);
		}
	}
}
