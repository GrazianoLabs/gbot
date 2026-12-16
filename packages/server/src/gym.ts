// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The NeMo Gym agent endpoint: `POST /v1/agents/<name>/gym/run` takes a Gym input line, runs it as an eval case on a
// fresh copy of the agent in a simulated world, and answers with the rollout and its reward, so NeMo Gym can drive a
// gbot agent like any Gym agent; `POST .../gym/verify` passes a request on to a Gym resources server. Off unless the
// config sets `gym`. See "NeMo Gym endpoint" in docs/PROGRAMMERS_MANUAL.md.
import type { Models } from "@earendil-works/pi-ai/models";
import { type AgentDefinition, redefineAgent, type Sampling } from "@gbot/sdk";
import { checkSampling, validateSampling } from "./definition.ts";
import { casesFromGym, runSuite, type Suite } from "./eval.ts";
import type { EvalMachine } from "./eval-machines.ts";
import type { World } from "./eval-world.ts";
import { type Grader, grader } from "./graders.ts";
import { gymVerify } from "./judges.ts";
import type { Rollout } from "./rollouts.ts";

export interface GymSettings {
	/**
	 * A NeMo Gym resources server, such as `http://127.0.0.1:8000`: each run's reward is its `/verify`, and
	 * `gym/verify` passes requests on to it. Without one a run's reward is `null`.
	 */
	readonly verifyUrl?: string;
	/** The simulated world each run happens in. Default `{}`: fake channels, approvals approved. */
	readonly world?: World;
	/**
	 * A clean machine per run, such as `firecrackerMachine()`. Needed when the agent's `computer` is not local, so a run
	 * never gets the host's shell in place of the agent's VM.
	 */
	readonly machine?: EvalMachine;
	/** Runs at once; more wait. Default 2. */
	readonly concurrency?: number;
	/** Per run. Default 10 minutes. */
	readonly timeoutMs?: number;
}

export interface GymEndpointOptions extends GymSettings {
	readonly agent: AgentDefinition | (() => AgentDefinition);
	readonly models: Models;
	/** Charges each run's model requests to the agent's daily budget. */
	readonly budget?: { charge(usd: number, model: string): void };
	readonly fetch?: typeof fetch;
	readonly onLog?: (line: string) => void;
}

/** What `gym/run` answers: the Gym verify response shape, plus gbot's own fields. */
export interface GymRunResult {
	readonly responses_create_params: Record<string, unknown>;
	readonly response: Rollout["response"] | null;
	readonly reward: number | null;
	readonly gbot: {
		readonly status: "pass" | "fail" | "error";
		readonly error?: string;
		/** The request's own tools, left out: the agent runs with its own (decision 6c). */
		readonly tools_ignored: number;
		readonly turns: number;
		readonly cost_usd: number;
		readonly rollout?: Rollout["gbot"];
	};
	readonly [field: string]: unknown;
}

/** The sampling settings a Gym line asks for, by the Responses API's names: `temperature` and `max_output_tokens`. */
function gymSampling(params: Record<string, unknown>): Sampling | undefined {
	const { temperature, max_output_tokens: maxTokens } = params;
	if (temperature === undefined && maxTokens === undefined) return undefined;
	return {
		...(temperature === undefined || temperature === null ? {} : { temperature: temperature as number }),
		...(maxTokens === undefined || maxTokens === null ? {} : { maxTokens: maxTokens as number }),
	};
}

/** One agent's Gym endpoint. Each run is a fresh agent on its own storage; the live agent is never touched. */
export class GymEndpoint {
	private readonly options: GymEndpointOptions;
	private running = 0;
	private readonly queue: (() => void)[] = [];

	constructor(options: GymEndpointOptions) {
		if (options.verifyUrl !== undefined && !/^https?:\/\//.test(options.verifyUrl)) {
			throw new TypeError("gym.verifyUrl must be an http:// or https:// URL");
		}
		this.options = options;
	}

	/** Run one Gym input line: its user messages, in order, then the agent's rollout of the last turn and its reward. */
	async run(line: Record<string, unknown>): Promise<GymRunResult> {
		const params = line.responses_create_params;
		if (params === null || typeof params !== "object") throw new GymError("the line has no responses_create_params");
		const tools = (params as { tools?: unknown }).tools;
		const [item] = await casesFromGym({ text: JSON.stringify(line) }, { graders: () => [] }).catch((error) => {
			throw new GymError((error as Error).message);
		});
		let rollouts: readonly Rollout[] = [];
		const capture = grader(
			"gym",
			(run) => {
				rollouts = run.rollouts;
				return { score: 1, reason: "ran" };
			},
			{ weight: 0 },
		);
		const { responses_create_params: _params, ...fields } = line;
		const graders: Grader[] = [capture];
		if (this.options.verifyUrl !== undefined) {
			graders.push(gymVerify(this.options.verifyUrl, { fields, fetch: this.options.fetch, name: "verify" }));
		}
		const live = typeof this.options.agent === "function" ? this.options.agent() : this.options.agent;
		// The line's own sampling settings are this run's, over the agent's: a rollout run can sample another way.
		const asked = gymSampling(params as Record<string, unknown>);
		const agent = asked === undefined ? live : redefineAgent(live, { sampling: { ...live.sampling, ...asked } });
		if (asked !== undefined) {
			try {
				validateSampling(agent.sampling, "responses_create_params");
				checkSampling(this.options.models, agent.model, agent.sampling, "gym");
			} catch (error) {
				throw new GymError((error as Error).message);
			}
		}
		const suite: Suite = {
			name: "gym",
			agent,
			world: this.options.world ?? {},
			...(this.options.machine === undefined ? {} : { machine: this.options.machine }),
			cases: [{ ...(item as NonNullable<typeof item>), id: "run", graders, timeoutMs: this.options.timeoutMs }],
		};
		await this.slot();
		try {
			const { results, summary } = await runSuite(suite, { models: this.options.models, k: 1, concurrency: 1 });
			const result = results[0];
			const costUsd = summary.costUsd ?? 0;
			if (costUsd > 0) this.options.budget?.charge(costUsd, agent.model.modelId);
			const last = rollouts.at(-1);
			const verify = result?.grades.find((grade) => grade.grader === "verify");
			const reward = this.options.verifyUrl === undefined || verify === undefined ? null : verify.score;
			this.options.onLog?.(`gym: a run ${result?.status ?? "error"}, reward ${reward}, $${costUsd.toFixed(4)}`);
			return {
				...fields,
				responses_create_params: params as Record<string, unknown>,
				response: last?.response ?? null,
				reward: result?.status === "error" ? null : reward,
				gbot: {
					status: result?.status ?? "error",
					...(result?.error === undefined ? {} : { error: result.error }),
					tools_ignored: Array.isArray(tools) ? tools.length : 0,
					turns: rollouts.length,
					cost_usd: costUsd,
					...(last === undefined ? {} : { rollout: last.gbot }),
				},
			};
		} finally {
			this.release();
		}
	}

	/** Pass a `/verify` request on to the Gym resources server, and its answer back. */
	async verify(body: string): Promise<{ status: number; body: string }> {
		const url = this.options.verifyUrl;
		if (url === undefined) throw new GymError("gym.verifyUrl is not set");
		const response = await (this.options.fetch ?? fetch)(`${url.replace(/\/+$/, "")}/verify`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body,
			signal: AbortSignal.timeout(60_000),
		});
		return { status: response.status, body: await response.text() };
	}

	private async slot(): Promise<void> {
		if (this.running < (this.options.concurrency ?? 2)) {
			this.running++;
			return;
		}
		await new Promise<void>((resolve) => this.queue.push(resolve));
		this.running++;
	}

	private release(): void {
		this.running--;
		this.queue.shift()?.();
	}
}

/** A request the endpoint cannot run, answered with 400. */
export class GymError extends Error {}
