// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Replay live traffic: the owners' messages from an agent's live turns, as eval cases that other models answer again.
// Run on several teacher models with k samples each, the replays multiply a few dozen live requests into enough
// judged answers to train on (`gbot export --from <run>/rollouts.jsonl --sft`). See "Training an open-weights model"
// in docs/PROGRAMMERS_MANUAL.md.
import type { ModelRef } from "@earendil-works/pi-durable";
import type { AgentDefinition } from "@gbot/sdk";
import { defineSuite, type EvalCase, type Suite } from "./eval.ts";
import type { EvalMachine } from "./eval-machines.ts";
import type { World } from "./eval-world.ts";
import { DEFAULT_ONLINE_RUBRIC } from "./feedback.ts";
import { answered } from "./graders.ts";
import { type Criterion, judge } from "./judges.ts";
import type { Rollout } from "./rollouts.ts";

export interface ReplayOptions {
	/** The agent that answers again; its model is what `--model` or `--variants` replace. */
	readonly agent: AgentDefinition;
	/** The suite's name. Default `<agent>-replay`. */
	readonly name?: string;
	/** Owner messages before the turn's own to send first, to rebuild the conversation. Default 2. */
	readonly context?: number;
	/** What a good answer is, for the judge. Default `DEFAULT_ONLINE_RUBRIC`. */
	readonly rubric?: string | readonly Criterion[];
	/** The judge. Default Claude Sonnet 5.5. */
	readonly judgeModel?: ModelRef;
	/** Most cases, the newest kept. Default all. */
	readonly maxCases?: number;
	/** Host each sample as `gbot serve` would, with fakes for email and Telegram; see `Suite.world`. */
	readonly world?: World;
	/** A clean machine per sample, such as `firecrackerMachine()`; see `Suite.machine`. */
	readonly machine?: EvalMachine;
}

function text(item: Record<string, unknown>): string {
	return (item.content as { text?: string }[]).map((part) => part.text ?? "").join("");
}

/** The owner messages a turn's case sends: the turn's own, after up to `context` before it. */
export function turnInputs(rollout: Rollout, context = 2): string[] {
	const users = rollout.responses_create_params.input
		.filter((item) => item.type === "message" && item.role === "user")
		.map(text);
	return users.slice(Math.max(0, users.length - 1 - context));
}

/** The case ID of a turn: `turn-<index>`, with the user's name first for an agent with `users`. */
function caseId(rollout: Rollout): string {
	const user = rollout.gbot.user === undefined ? "" : `${rollout.gbot.user}-`;
	return `${user}turn-${rollout.gbot.turn_index}`.replace(/[^A-Za-z0-9_-]/g, "-");
}

/**
 * A suite with one case per live turn that answered a message: the turn's message after the `context` before it,
 * graded by `answered()` and an LLM judge whose score is the sample's reward. Turns that a routine or a helper started are left out, as are copies of
 * the same messages. Each case is tagged with the turn's day (`day:2026-11-04`), channels and user, for `--only`.
 * The agent's memory, files and routines at the time are not replayed.
 */
export function replaySuite(rollouts: readonly Rollout[], options: ReplayOptions): Suite {
	const seen = new Set<string>();
	const cases: EvalCase[] = [];
	for (const rollout of rollouts) {
		if (rollout.gbot.trigger !== "message" || rollout.gbot.helper !== undefined) continue;
		const inputs = turnInputs(rollout, options.context ?? 2);
		if (inputs.length === 0 || inputs.at(-1)?.trim() === "") continue;
		const key = JSON.stringify([rollout.gbot.user ?? "", inputs]);
		if (seen.has(key)) continue;
		seen.add(key);
		cases.push({
			id: caseId(rollout),
			input: inputs,
			tags: [
				`day:${rollout.gbot.started_at.slice(0, 10)}`,
				...rollout.gbot.channels.map((channel) => `channel:${channel}`),
				...(rollout.gbot.user === undefined ? [] : [`user:${rollout.gbot.user}`]),
			],
		});
	}
	const kept = options.maxCases === undefined ? cases : cases.slice(Math.max(0, cases.length - options.maxCases));
	if (kept.length === 0) throw new Error("no live turns to replay: none answered a message");
	return defineSuite({
		name: options.name ?? `${options.agent.name}-replay`,
		agent: options.agent,
		cases: kept,
		graders: [
			// The reward is the judge's score alone; a sample passes when it answered and the judge gave 0.8 or more.
			answered({ weight: 0, required: true }),
			judge(options.rubric ?? DEFAULT_ONLINE_RUBRIC, {
				required: true,
				passAt: 0.8,
				...(options.judgeModel === undefined ? {} : { model: options.judgeModel }),
			}),
		],
		...(options.world === undefined ? {} : { world: options.world }),
		...(options.machine === undefined ? {} : { machine: options.machine }),
	});
}
