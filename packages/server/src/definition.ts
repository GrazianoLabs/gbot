// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An agent's definition while it runs: the model and instructions its conversations use now, which a host can change
// without a restart, and the record of which definition each turn ran on. See "Changing an agent while it runs" in
// docs/PROGRAMMERS_MANUAL.md.
import { createHash } from "node:crypto";
import type { Models } from "@earendil-works/pi-ai/models";
import { defineDoc, type ModelRef } from "@earendil-works/pi-durable";
import type { Sampling } from "@gbot/sdk";
import { canonicalJson } from "./audit.ts";

/** A change to a running agent. A field left out keeps what the agent runs on now. */
export interface DefinitionChange {
	readonly model?: ModelRef;
	/** `null` removes the instructions. */
	readonly instructions?: string | null;
	/** Replaces the sampling settings as a whole. `null` removes them: the provider's defaults again. */
	readonly sampling?: Sampling | null;
	/** The caller's own name for the definition, such as a release ID: reported with every turn. `null` removes it. */
	readonly label?: string | null;
}

/** What an agent runs on now. */
export interface Definition {
	/** Names the model, the instructions and the sampling settings: the same three always have the same revision. */
	readonly revision: string;
	readonly label?: string;
	readonly model: ModelRef;
	readonly instructions?: string;
	/** The sampling settings sent with every request, when any are set. */
	readonly sampling?: Sampling;
	/** Since when, as an ISO time: when it was changed, or when the server started for one that never was. */
	readonly since: string;
	/** `config`: as the config file defines the agent. `api`: changed while running, with `redefine()` or the API. */
	readonly source: "config" | "api";
}

/** The definition a turn ran on. */
export interface TurnDefinition {
	readonly revision: string;
	readonly label?: string;
	/** The definition changed while the turn ran: it started on an earlier one, and `revision` is the one it ended on. */
	readonly mixed?: true;
}

/**
 * One definition the agent has run on, and since when (epoch milliseconds, wall clock). `at: 0` is the definition a
 * storage has had since it was made.
 */
export type DefinitionSpan = { revision: string; label?: string; at: number };

type Override = {
	model?: { provider: string; modelId: string };
	instructions?: string | null;
	/** `null`: none, whatever the config says. */
	sampling?: StoredSampling | null;
	label?: string;
};

/** `Sampling` as a document holds it. */
export type StoredSampling = {
	temperature?: number;
	maxTokens?: number;
	thinkingLevel?: NonNullable<Sampling["thinkingLevel"]>;
	params?: Record<string, string | number | boolean | null>;
};

export type DefinitionStore = {
	/** The revision of the config's own definition when `override` was made: a config that changes since drops it. */
	base?: string;
	/** What was changed while running. */
	override?: Override;
	/** The definitions the agent ran on, oldest first; the last `HISTORY_KEPT`. */
	history: DefinitionSpan[];
	/** The agent has had sampling settings at some time: its conversations say in their transcripts which. */
	sampled?: boolean;
};

/** The entry that says which sampling settings a conversation's requests are sent with from there on. */
export const SAMPLING_ENTRY = "gbot.sampling";

type SamplingMark = {
	/** The canonical JSON of the settings the conversation's last `gbot.sampling` entry holds; `""` for none. */
	current: string;
};

/** What a conversation's transcript last said about its sampling settings. */
export const SamplingDoc = defineDoc<SamplingMark>({
	kind: "gbot.sampling",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ current: "" }),
	checkpointWhen: () => true,
});

export const DefinitionDoc = defineDoc<DefinitionStore>({
	kind: "gbot.definition",
	version: 1,
	scope: "session",
	initial: () => ({ history: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export const HISTORY_KEPT = 100;

/**
 * The revision of a model, instructions and sampling settings: 12 hex digits of their SHA-256. It depends on nothing
 * else, so two servers that run the same model on the same instructions with the same settings report the same
 * revision, and a caller can compute it beforehand. Without sampling settings it is the hash of
 * `<provider>/<modelId>\n<instructions>`; with them, a line feed and their canonical JSON follow.
 */
export function definitionRevision(model: ModelRef, instructions: string | undefined, sampling?: Sampling): string {
	const settings = samplingKey(sampling);
	return createHash("sha256")
		.update(`${model.provider}/${model.modelId}\n${instructions ?? ""}${settings === "" ? "" : `\n${settings}`}`)
		.digest("hex")
		.slice(0, 12);
}

/** Sampling settings as one canonical line; `""` for none. */
export function samplingKey(sampling: Sampling | null | undefined): string {
	const set = cleanSampling(sampling);
	return set === undefined ? "" : canonicalJson(set);
}

/** Sampling settings without empty parts; `undefined` when nothing is set. */
export function cleanSampling(sampling: Sampling | null | undefined): StoredSampling | undefined {
	if (sampling === null || sampling === undefined) return undefined;
	const params = Object.entries(sampling.params ?? {});
	const set: StoredSampling = {
		...(sampling.temperature === undefined ? {} : { temperature: sampling.temperature }),
		...(sampling.maxTokens === undefined ? {} : { maxTokens: sampling.maxTokens }),
		...(sampling.thinkingLevel === undefined ? {} : { thinkingLevel: sampling.thinkingLevel }),
		...(params.length === 0 ? {} : { params: Object.fromEntries(params) }),
	};
	return Object.keys(set).length === 0 ? undefined : set;
}

export const THINKING_LEVELS: readonly NonNullable<Sampling["thinkingLevel"]>[] = Object.freeze([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

/** Reject sampling settings that are not ones, with a message naming the field. */
export function validateSampling(sampling: unknown, where = "sampling"): asserts sampling is Sampling {
	if (sampling === null || typeof sampling !== "object" || Array.isArray(sampling)) {
		throw new TypeError(
			`${where} must be an object with \`temperature\`, \`maxTokens\`, \`thinkingLevel\` or \`params\``,
		);
	}
	const { temperature, maxTokens, thinkingLevel, params, ...rest } = sampling as Record<string, unknown>;
	const unknown = Object.keys(rest);
	if (unknown.length > 0) {
		throw new TypeError(
			`${where} has \`temperature\`, \`maxTokens\`, \`thinkingLevel\` and \`params\`, not \`${unknown[0]}\``,
		);
	}
	if (
		temperature !== undefined &&
		!(typeof temperature === "number" && Number.isFinite(temperature) && temperature >= 0 && temperature <= 2)
	) {
		throw new TypeError(`${where}.temperature must be a number from 0 to 2`);
	}
	if (maxTokens !== undefined && !(Number.isSafeInteger(maxTokens) && (maxTokens as number) > 0)) {
		throw new TypeError(`${where}.maxTokens must be a positive whole number`);
	}
	if (thinkingLevel !== undefined && !THINKING_LEVELS.includes(thinkingLevel as never)) {
		throw new TypeError(`${where}.thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}`);
	}
	if (params !== undefined) {
		if (params === null || typeof params !== "object" || Array.isArray(params)) {
			throw new TypeError(`${where}.params must be an object of the provider's own parameter names`);
		}
		for (const [name, value] of Object.entries(params)) {
			const plain = value === null || ["string", "number", "boolean"].includes(typeof value);
			if (!plain || (typeof value === "number" && !Number.isFinite(value))) {
				throw new TypeError(`${where}.params.${name} must be a string, a number, true, false or null`);
			}
		}
	}
}

/** The APIs whose adapters add `Sampling.params` to the request body. */
const PARAMS_APIS: readonly string[] = ["openai-completions", "openai-responses", "azure-openai-responses"];

/**
 * Reject sampling settings that the model would not get, so that nobody believes a setting is in force that is not:
 * pi-ai leaves a `temperature` out of a request to a Claude model that takes none or that thinks, and ignores
 * `params` for an API that is not OpenAI-compatible. A model the catalog does not know is `checkModels()`'s to report.
 */
export function checkSampling(models: Models, model: ModelRef, sampling: Sampling | undefined, where: string): void {
	const set = cleanSampling(sampling);
	if (set === undefined) return;
	const known = models.getModel(model.provider, model.modelId) as
		| {
				api?: string;
				compat?: { supportsTemperature?: boolean; supportsMidConvoEffort?: boolean };
				thinkingLevelMap?: Record<string, unknown>;
				reasoning?: boolean;
		  }
		| undefined;
	if (known === undefined) return;
	const name = `${model.provider}/${model.modelId}`;
	if (set.temperature !== undefined && known.api === "anthropic-messages") {
		if (known.compat?.supportsTemperature === false || known.compat?.supportsMidConvoEffort === true) {
			throw new TypeError(
				`${where}: ${name} takes no \`temperature\`; leave it out, or use \`thinkingLevel\` to steer the model`,
			);
		}
		if (set.thinkingLevel !== undefined && set.thinkingLevel !== "off") {
			throw new TypeError(`${where}: ${name} takes no \`temperature\` while it thinks; set one of the two`);
		}
	}
	if (set.params !== undefined && !PARAMS_APIS.includes(known.api ?? "")) {
		throw new TypeError(
			`${where}: \`params\` are sent only to models with an OpenAI-compatible API, and ${name} is not one`,
		);
	}
	if (set.thinkingLevel !== undefined) {
		// pi-ai moves a level the model does not have to the nearest one it has.
		if (set.thinkingLevel !== "off" && known.reasoning !== true) {
			throw new TypeError(`${where}: ${name} does not think; leave \`thinkingLevel\` out`);
		}
		if (known.thinkingLevelMap?.[set.thinkingLevel] === null) {
			throw new TypeError(`${where}: ${name} has no thinking level \`${set.thinkingLevel}\``);
		}
	}
}

/** Sampling settings as pi-ai's request options. */
export function samplingOptions(sampling: Sampling | undefined): Record<string, unknown> {
	const set = cleanSampling(sampling);
	if (set === undefined) return {};
	return {
		...(set.temperature === undefined ? {} : { temperature: set.temperature }),
		...(set.maxTokens === undefined ? {} : { maxTokens: set.maxTokens }),
		...(set.params === undefined ? {} : { samplingParams: set.params }),
	};
}

/** Reject a change that is not one, with a message naming the field. */
export function validateDefinitionChange(change: unknown): asserts change is DefinitionChange {
	if (change === null || typeof change !== "object" || Array.isArray(change)) {
		throw new TypeError("the definition must be an object with `model`, `instructions`, `sampling` or `label`");
	}
	const { model, instructions, sampling, label, ...rest } = change as Record<string, unknown>;
	const unknown = Object.keys(rest);
	if (unknown.length > 0) {
		throw new TypeError(
			`a definition has \`model\`, \`instructions\`, \`sampling\` and \`label\`, not \`${unknown[0]}\``,
		);
	}
	if (sampling !== undefined && sampling !== null) validateSampling(sampling);
	if (model !== undefined) {
		const ref = model as Partial<ModelRef> | null;
		if (ref === null || typeof ref !== "object" || !isName(ref.provider) || !isName(ref.modelId)) {
			throw new TypeError('`model` must be { "provider": "...", "modelId": "..." }');
		}
	}
	if (instructions !== undefined && instructions !== null && typeof instructions !== "string") {
		throw new TypeError("`instructions` must be a string, or null for none");
	}
	if (label !== undefined && label !== null && (typeof label !== "string" || label === "" || label.length > 200)) {
		throw new TypeError("`label` must be a string of 1 to 200 characters, or null for none");
	}
}

function isName(value: unknown): value is string {
	return typeof value === "string" && value !== "";
}

/** An override with a change applied on top: later fields win, and a `null` label is dropped. */
export function mergeOverride(current: Override | undefined, change: DefinitionChange): Override {
	const next: Override = { ...current };
	if (change.model !== undefined) next.model = { provider: change.model.provider, modelId: change.model.modelId };
	if (change.instructions !== undefined) next.instructions = change.instructions;
	if (change.sampling !== undefined) next.sampling = cleanSampling(change.sampling) ?? null;
	if (change.label === null) delete next.label;
	else if (change.label !== undefined) next.label = change.label;
	return next;
}

/**
 * The definition in force when a turn answered at `answeredAt`, from the agent's history, and whether another was in
 * force when the turn's input arrived. `undefined` for a turn older than the history.
 */
export function definitionAt(
	history: readonly DefinitionSpan[],
	answeredAt: number,
	startedAt?: number,
): TurnDefinition | undefined {
	const span = history.findLast((each) => each.at <= answeredAt);
	if (span === undefined) return undefined;
	const started = startedAt === undefined ? undefined : history.findLast((each) => each.at <= startedAt);
	const mixed = started !== undefined && started !== span;
	return {
		revision: span.revision,
		...(span.label === undefined ? {} : { label: span.label }),
		...(mixed ? { mixed: true as const } : {}),
	};
}
