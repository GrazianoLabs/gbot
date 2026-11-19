// An agent's definition while it runs: the model and instructions its conversations use now, which a host can change
// without a restart, and the record of which definition each turn ran on. See "Changing an agent while it runs" in
// docs/PROGRAMMERS_MANUAL.md.
import { createHash } from "node:crypto";
import { defineDoc, type ModelRef } from "@earendil-works/pi-durable";

/** A change to a running agent. A field left out keeps what the agent runs on now. */
export interface DefinitionChange {
	readonly model?: ModelRef;
	/** `null` removes the instructions. */
	readonly instructions?: string | null;
	/** The caller's own name for the definition, such as a release ID: reported with every turn. `null` removes it. */
	readonly label?: string | null;
}

/** What an agent runs on now. */
export interface Definition {
	/** Names the model and the instructions: the same pair always has the same revision. */
	readonly revision: string;
	readonly label?: string;
	readonly model: ModelRef;
	readonly instructions?: string;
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

type Override = { model?: { provider: string; modelId: string }; instructions?: string | null; label?: string };

export type DefinitionStore = {
	/** The revision of the config's own definition when `override` was made: a config that changes since drops it. */
	base?: string;
	/** What was changed while running. */
	override?: Override;
	/** The definitions the agent ran on, oldest first; the last `HISTORY_KEPT`. */
	history: DefinitionSpan[];
};

export const DefinitionDoc = defineDoc<DefinitionStore>({
	kind: "gbot.definition",
	version: 1,
	scope: "session",
	initial: () => ({ history: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

export const HISTORY_KEPT = 100;

/**
 * The revision of a model and instructions: 12 hex digits of their SHA-256. It depends on nothing else, so two servers
 * that run the same model on the same instructions report the same revision, and a caller can compute it beforehand.
 */
export function definitionRevision(model: ModelRef, instructions: string | undefined): string {
	return createHash("sha256")
		.update(`${model.provider}/${model.modelId}\n${instructions ?? ""}`)
		.digest("hex")
		.slice(0, 12);
}

/** Reject a change that is not one, with a message naming the field. */
export function validateDefinitionChange(change: unknown): asserts change is DefinitionChange {
	if (change === null || typeof change !== "object" || Array.isArray(change)) {
		throw new TypeError("the definition must be an object with `model`, `instructions` or `label`");
	}
	const { model, instructions, label, ...rest } = change as Record<string, unknown>;
	const unknown = Object.keys(rest);
	if (unknown.length > 0) {
		throw new TypeError(`a definition has \`model\`, \`instructions\` and \`label\`, not \`${unknown[0]}\``);
	}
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
