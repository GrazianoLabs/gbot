// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Eval suites and their runner: run an agent over a suite of cases, each sample in a fresh storage and a clean
// working directory, grade what it did, and write rollouts with rewards, a summary and a report. See "Evaluating
// agents" in docs/PROGRAMMERS_MANUAL.md.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { EnvTarget, Extension, HarnessOptions, ModelRef } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { MicrovmComputer } from "@gbot/computer";
import type { AgentDefinition } from "@gbot/sdk";
import { AgentHost } from "./agent-host.ts";
import type { Variant } from "./eval-compare.ts";
import { readEffects } from "./eval-effects.ts";
import { type EvalMachine, execIn } from "./eval-machines.ts";
import {
	type OpenWorld,
	openWorld,
	type SimulatedUser,
	type Step,
	type World,
	type WorldRecord,
} from "./eval-world.ts";
import { answerIncludes, type Grader } from "./graders.ts";
import { exportRollouts, type Rollout } from "./rollouts.ts";
import { openSqlite } from "./serve.ts";

export const EVAL_RESULT_SCHEMA = "gbot-eval/1";

export interface CaseContext {
	/**
	 * The sample's working directory: the agent's computer runs its tools here. On a `machine`, a path inside it.
	 */
	readonly workdir: string;
	readonly case: EvalCase;
	readonly sample: number;
}

/** What a case's `setup` gets: the context, and a shell on the sample's computer in its working directory. */
export interface CaseSetupContext extends CaseContext {
	/** The computer's pi-durable environment at the working directory, for `writeFile()` and the like. */
	readonly env?: ExecutionEnv;
	/** Run a shell command in the working directory. */
	exec(command: string): Promise<{ readonly code: number; readonly output: string }>;
}

export interface EvalCase {
	/** Unique in the suite; used in reports and file names. */
	readonly id: string;
	/** One message, or several sent one after another, each after the previous answer. Give this or `steps`. */
	readonly input?: string | readonly string[];
	/**
	 * Messages and time passing, in order: `"text"` or `{ say }` sends a message and waits for the answer, `{ wait:
	 * "2h" }` or `{ until: ISO }` moves the world's clock and runs what falls due (routines, retries). Time steps need
	 * the suite's `world` with `start`.
	 */
	readonly steps?: readonly Step[];
	/** A simulated user who talks to the agent after the input or steps, until they are done. Needs the suite's `world`. */
	readonly user?: SimulatedUser;
	/** Graders for this case, after the suite's own. */
	readonly graders?: readonly Grader[];
	/** Runs before the first input, for example to put files in the working directory. */
	readonly setup?: (context: CaseSetupContext) => void | Promise<void>;
	readonly tags?: readonly string[];
	/** The expected answer, kept when the suite is written as NeMo Gym JSONL. Graders do not read it. */
	readonly expected?: string;
	/** Per sample. Default 10 minutes. */
	readonly timeoutMs?: number;
}

export interface Suite {
	readonly name: string;
	readonly agent: AgentDefinition;
	readonly cases: readonly EvalCase[];
	/** Graders every case gets. */
	readonly graders?: readonly Grader[];
	/** Samples per case, for pass@k. Default 1. */
	readonly k?: number;
	/** Samples run at once. Default 4. */
	readonly concurrency?: number;
	/** Extra extensions for the agent, such as the tools the cases need. */
	readonly extensions?: readonly Extension[];
	/**
	 * The agent's computer for a sample. Default: this machine, in the sample's working directory (`localComputer()`
	 * with no isolation). Return pi-durable's `HarnessOptions.env`.
	 */
	readonly computer?: (context: CaseContext) => HarnessOptions["env"] | Promise<HarnessOptions["env"]>;
	/**
	 * A clean machine per sample instead: `firecrackerMachine()` (a microVM booted from a copy of a base disk) or
	 * `testMachine()`. Prepared once per run, copied for each sample, stopped and deleted after it.
	 */
	readonly machine?: EvalMachine;
	/**
	 * Host each sample as `gbot serve` does, in a simulated world: routines, approvals, `send_email` and the rest from
	 * `world.config`, a clock the steps move, fakes for SendGrid and Telegram, and a policy that answers approvals.
	 */
	readonly world?: World;
	/**
	 * Named changes to the agent (model, instructions, tools, extensions) to compare in one go with `runVariants()`
	 * or `gbot eval run --variants a,b`.
	 */
	readonly variants?: Readonly<Record<string, Variant>>;
}

/** A case's messages from its owner: `input`, or the message steps. */
export function caseInputs(item: EvalCase): string[] {
	if (item.steps !== undefined) {
		return item.steps.flatMap((step) => (typeof step === "string" ? [step] : "say" in step ? [step.say] : []));
	}
	if (item.input === undefined) return [];
	return typeof item.input === "string" ? [item.input] : [...item.input];
}

/** A suite, checked: unique case IDs, at least one case, and at least one grader per case. */
export function defineSuite(suite: Suite): Suite {
	if (suite.cases.length === 0) throw new TypeError(`suite ${suite.name}: no cases`);
	const seen = new Set<string>();
	for (const item of suite.cases) {
		if (item.id === "" || /[/\\]/.test(item.id)) throw new TypeError(`suite ${suite.name}: bad case id ${item.id}`);
		if (seen.has(item.id)) throw new TypeError(`suite ${suite.name}: case ${item.id} appears twice`);
		seen.add(item.id);
		if ((suite.graders?.length ?? 0) + (item.graders?.length ?? 0) === 0) {
			throw new TypeError(`suite ${suite.name}: case ${item.id} has no grader`);
		}
		if (item.input !== undefined && item.steps !== undefined) {
			throw new TypeError(`suite ${suite.name}: case ${item.id}: give \`input\` or \`steps\`, not both`);
		}
		const timed = (item.steps ?? []).some((step) => typeof step !== "string" && !("say" in step));
		if ((timed || item.user !== undefined) && suite.world === undefined) {
			throw new TypeError(
				`suite ${suite.name}: case ${item.id}: time steps and a simulated user need the suite's \`world\``,
			);
		}
		if (timed && suite.world?.start === undefined) {
			throw new TypeError(`suite ${suite.name}: case ${item.id}: time steps need \`world.start\``);
		}
		if (caseInputs(item).length === 0 && item.user === undefined) {
			throw new TypeError(`suite ${suite.name}: case ${item.id} has no input`);
		}
	}
	if (suite.machine !== undefined && suite.computer !== undefined) {
		throw new TypeError(`suite ${suite.name}: give \`machine\` or \`computer\`, not both`);
	}
	if (suite.k !== undefined && !(Number.isInteger(suite.k) && suite.k >= 1)) {
		throw new TypeError(`suite ${suite.name}: k must be a whole number, 1 or more`);
	}
	return Object.freeze({ ...suite });
}

export interface ToolCallRecord {
	readonly name: string;
	readonly arguments: Record<string, unknown>;
	readonly output: string;
	readonly error: boolean;
	/** Which input's turn made the call, from 0. */
	readonly turn: number;
}

export interface SampleMetrics {
	readonly turns: number;
	readonly requests: number;
	readonly toolCalls: number;
	readonly toolErrors: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly costUsd: number;
	readonly durationMs: number;
	readonly compactions: number;
}

/** What a grader sees: one sample of one case. */
export interface CaseRun {
	readonly suite: string;
	readonly case: EvalCase;
	readonly sample: number;
	readonly inputs: readonly string[];
	/** The final answer to each input. */
	readonly answers: readonly string[];
	/** The final answer to the last input. */
	readonly answer: string;
	/** Why an input got no answer, if one did not. */
	readonly unanswered?: string;
	readonly toolCalls: readonly ToolCallRecord[];
	readonly rollouts: readonly Rollout[];
	readonly metrics: SampleMetrics;
	/** The sample's working directory; on a `machine`, a path inside it. */
	readonly workdir: string;
	/** Run a shell command on the sample's computer, in its working directory, after the agent is done. */
	exec(command: string): Promise<{ readonly code: number; readonly output: string }>;
	/** What the simulated world saw, when the suite has a `world`: emails, approvals, routines, the user's messages. */
	readonly world?: WorldRecord;
	/** The run's models, for graders that ask a model, such as `judge()`. */
	readonly models: Models;
	/** The keys tools recorded with `recordEffect()` during a durability eval, in order; empty otherwise. */
	readonly effects: readonly string[];
	/** How many times a durability eval killed the agent's process during this sample. */
	readonly kills: number;
}

export interface Grade {
	readonly grader: string;
	readonly score: number;
	readonly pass: boolean;
	readonly weight: number;
	readonly required: boolean;
	readonly reason?: string;
	/** What the grader spent on a model, such as a judge's; not part of the agent's cost. */
	readonly costUsd?: number;
}

export interface SampleResult {
	readonly schema: typeof EVAL_RESULT_SCHEMA;
	readonly case: string;
	readonly sample: number;
	/** `error`: the agent's run or a grader failed; the sample is left out of the mean reward. */
	readonly status: "pass" | "fail" | "error";
	/** The weighted mean of the grades, from 0 to 1; `null` on an error. */
	readonly reward: number | null;
	readonly grades: readonly Grade[];
	readonly error?: string;
	readonly answer: string;
	readonly metrics: SampleMetrics;
	readonly tags: readonly string[];
	/** In a durability eval: how many times the agent's process was killed during the sample. */
	readonly kills?: number;
}

export interface CaseSummary {
	readonly case: string;
	readonly samples: number;
	readonly passed: number;
	readonly errors: number;
	readonly meanReward: number | null;
}

export interface SuiteSummary {
	readonly schema: typeof EVAL_RESULT_SCHEMA;
	readonly suite: string;
	readonly model: string;
	/** The variant's name, when the run had one. */
	readonly variant?: string;
	/** In a durability eval: the seed of the kill points, and the kills over all samples. */
	readonly chaos?: { readonly seed: number; readonly kills: number };
	readonly k: number;
	readonly startedAt: string;
	readonly endedAt: string;
	readonly cases: number;
	readonly samples: number;
	readonly errors: number;
	/** Mean reward over the samples that did not error. */
	readonly meanReward: number | null;
	/** Share of samples that passed, of those that did not error. */
	readonly passRate: number | null;
	/** Share of cases where at least one of the k samples passed. */
	readonly passAtK: number | null;
	/** Share of cases where all k samples passed. */
	readonly passHatK: number | null;
	readonly costUsd: number;
	/** What graders spent on models, such as judges: apart from the agent's `costUsd`. */
	readonly graderCostUsd: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	/** Cache reads over all input tokens. */
	readonly cacheHitRate: number | null;
	readonly toolCalls: number;
	readonly toolErrors: number;
	readonly compactions: number;
	/** Mean time per sample. */
	readonly meanDurationMs: number;
	readonly perCase: readonly CaseSummary[];
}

export interface SuiteRun {
	readonly summary: SuiteSummary;
	readonly results: readonly SampleResult[];
	/** The results directory, when `outDir` was given. */
	readonly dir?: string;
}

export interface RunSuiteOptions {
	readonly models: Models;
	/** Replaces the agent's model, for example to run the suite on Sonnet 5.5. */
	readonly model?: ModelRef;
	/** Changes to the agent for this run, named in the summary; applied after `model`. */
	readonly variant?: Variant & { readonly name: string };
	readonly k?: number;
	readonly concurrency?: number;
	/** Only cases with one of these IDs or tags. */
	readonly only?: readonly string[];
	/** Write `results.jsonl`, `rollouts.jsonl`, `summary.json` and `report.md` to a new directory under this one. */
	readonly outDir?: string;
	/** Keep each sample's storage and working directory (printed in the result's `error` or the report). */
	readonly keep?: boolean;
	/** Called after each sample, for progress output. */
	readonly onResult?: (result: SampleResult) => void;
	/**
	 * Runs a sample's messages before the runner does, in the sample's directory (`agent.sqlite`, `work/`); the
	 * runner then reads the answers back by request ID. `runChaos()` uses it to run them in processes it kills.
	 */
	readonly drive?: (sample: SampleDrive) => Promise<{ readonly kills: number }>;
	/** With `drive`: the seed of the kill points, kept in the summary. */
	readonly chaosSeed?: number;
}

/** What a `drive` hook gets. */
export interface SampleDrive {
	readonly case: EvalCase;
	readonly sample: number;
	/** Holds `agent.sqlite`, the working directory `work/`, and the effect ledger `effects.log`. */
	readonly dir: string;
	readonly timeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/** Run every case `k` times, each sample on a fresh storage and working directory, and grade it. */
export async function runSuite(suite: Suite, options: RunSuiteOptions): Promise<SuiteRun> {
	const k = options.k ?? suite.k ?? 1;
	let concurrency = Math.max(1, options.concurrency ?? suite.concurrency ?? 4);
	const { name: variantName, ...variant } = options.variant ?? { name: undefined };
	const agent = Object.freeze({
		...suite.agent,
		...(options.model === undefined ? {} : { model: options.model }),
		...variant,
	});
	const cases = suite.cases.filter(
		(item) =>
			options.only === undefined ||
			options.only.includes(item.id) ||
			(item.tags ?? []).some((tag) => options.only?.includes(tag)),
	);
	if (cases.length === 0) throw new Error(`suite ${suite.name}: no case matches ${options.only?.join(", ")}`);
	const startedAt = new Date();
	const scratch = await mkdtemp(join(tmpdir(), "gbot-eval-"));
	if (suite.machine !== undefined) {
		const slots = (await suite.machine.slots?.()) ?? concurrency;
		concurrency = Math.min(concurrency, slots);
		try {
			await suite.machine.prepare(join(scratch, "base"));
		} catch (error) {
			await rm(scratch, { recursive: true, force: true });
			throw new Error(`suite ${suite.name}: preparing ${suite.machine.name} failed: ${(error as Error).message}`);
		}
	}
	const jobs = cases.flatMap((item) => Array.from({ length: k }, (_, sample) => ({ item, sample })));
	const results: SampleResult[] = new Array(jobs.length);
	const rollouts: Rollout[][] = new Array(jobs.length);
	let next = 0;
	const worker = async () => {
		while (next < jobs.length) {
			const index = next++;
			const job = jobs[index] as (typeof jobs)[number];
			const done = await runSample(
				suite,
				agent,
				job.item,
				job.sample,
				options.models,
				scratch,
				options.keep === true,
				options.drive,
			);
			results[index] = done.result;
			rollouts[index] = done.rollouts;
			options.onResult?.(done.result);
		}
	};
	try {
		await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
	} finally {
		if (options.keep !== true) await rm(scratch, { recursive: true, force: true });
	}
	const summary = {
		...summarize(suite.name, `${agent.model.provider}/${agent.model.modelId}`, k, startedAt, results),
		...(variantName === undefined ? {} : { variant: variantName }),
		...(options.drive === undefined
			? {}
			: {
					chaos: {
						seed: options.chaosSeed ?? 0,
						kills: results.reduce((sum, result) => sum + (result.kills ?? 0), 0),
					},
				}),
	};
	if (options.outDir === undefined) return { summary, results };
	const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
	const dir = resolve(options.outDir, `${safe(suite.name)}-${stamp}`);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "results.jsonl"), results.map((result) => `${JSON.stringify(result)}\n`).join(""));
	await writeFile(
		join(dir, "rollouts.jsonl"),
		rollouts
			.flatMap((lines, index) => {
				const result = results[index] as SampleResult;
				return lines.map((rollout) => ({
					...rollout,
					reward: result.reward,
					gbot: { ...rollout.gbot, eval: { suite: suite.name, case: result.case, sample: result.sample } },
				}));
			})
			.map((line) => `${JSON.stringify(line)}\n`)
			.join(""),
	);
	await writeFile(join(dir, "summary.json"), `${JSON.stringify(summary, null, "\t")}\n`);
	await writeFile(join(dir, "report.md"), report(summary, results));
	return { summary, results, dir };
}

async function runSample(
	suite: Suite,
	agent: AgentDefinition,
	item: EvalCase,
	sample: number,
	models: Models,
	scratch: string,
	keep: boolean,
	drive?: RunSuiteOptions["drive"],
): Promise<{ result: SampleResult; rollouts: Rollout[] }> {
	const base = join(scratch, `${safe(item.id)}-${sample}`);
	const localDir = join(base, "work");
	const inputs = caseInputs(item);
	const started = Date.now();
	const answers: string[] = [];
	let unanswered: string | undefined;
	let rollouts: Rollout[] = [];
	let failure: string | undefined;
	let host: AgentHost | undefined;
	let world: OpenWorld | undefined;
	let seen: WorldRecord | undefined;
	let machine: MicrovmComputer | undefined;
	let env: ExecutionEnv | undefined;
	let workdir = localDir;
	const grades: Grade[] = [];
	let run: CaseRun | undefined;
	let kills = 0;
	try {
		try {
			await mkdir(localDir, { recursive: true });
			if (drive !== undefined) {
				// The case's setup first, then the messages in the driver's processes.
				const local = new NodeExecutionEnv({ cwd: localDir });
				await item.setup?.({ workdir: localDir, case: item, sample, env: local, exec: (c) => execIn(local, c) });
				kills = (await drive({ case: item, sample, dir: base, timeoutMs: item.timeoutMs ?? DEFAULT_TIMEOUT_MS }))
					.kills;
			}
			let computer: HarnessOptions["env"];
			if (suite.machine !== undefined) {
				machine = await suite.machine.copy(join(base, "machine"));
				computer = machine;
			} else if (suite.computer !== undefined) {
				computer = await suite.computer({ workdir: localDir, case: item, sample });
			} else {
				computer = async () => new NodeExecutionEnv({ cwd: localDir });
			}
			if (suite.world !== undefined) {
				world = await openWorld({
					agent: { ...agent, extensions: [...(agent.extensions ?? []), ...(suite.extensions ?? [])] },
					world: suite.world,
					models,
					dir: base,
					env: computer,
				});
				host = world.host;
			} else {
				host = await AgentHost.open({
					agent,
					storage: await openSqlite(join(base, "agent.sqlite")),
					models,
					env: computer,
					extensions: suite.extensions,
				});
			}
			const opened = host;
			if (typeof computer === "function") {
				env = await (computer as (target: EnvTarget) => Promise<ExecutionEnv>)({
					conversationId: opened.root.id,
				} as EnvTarget);
				workdir = env.cwd;
			}
			const shell = env;
			const exec = async (command: string) => {
				if (shell === undefined) throw new Error("this suite's computer cannot run commands for graders");
				return execIn(shell, command);
			};
			if (drive === undefined) {
				await item.setup?.({ workdir, case: item, sample, ...(shell === undefined ? {} : { env: shell }), exec });
			}
			const sent: string[] = [];
			const ask = async (input: string) => {
				// Request IDs make a message the driver sent already return its answer instead of running again.
				const requestId = `eval-input-${sent.length}`;
				const result = world === undefined ? await opened.ask(input, { requestId }) : await world.ask(input);
				sent.push(input);
				if (result.status === "done") answers.push(result.text);
				else {
					answers.push("");
					unanswered ??= `input ${answers.length} got no answer: ${result.reason}`;
				}
			};
			await withTimeout(
				(async () => {
					const steps: readonly Step[] = item.steps ?? inputs;
					for (const step of steps) {
						if (typeof step === "string") await ask(step);
						else if ("say" in step) await ask(step.say);
						else await (world as OpenWorld).advance(step);
					}
					if (item.user !== undefined && world !== undefined) {
						const history = sent.map((text, index) => ({ user: text, agent: answers[index] ?? "" }));
						const turns = await world.simulate(item.user, models, history);
						for (const turn of turns) {
							sent.push(turn.user);
							answers.push(turn.agent);
						}
					}
				})(),
				item.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			);
			inputs.splice(0, inputs.length, ...sent);
			if (world !== undefined) seen = await world.record();
			rollouts = (await exportRollouts(opened.root, { agent: agent.name }, BACKGROUND_CONTEXT)).rollouts;
			const toolCalls = toolCallsOf(rollouts);
			run = {
				suite: suite.name,
				case: item,
				sample,
				inputs,
				answers,
				answer: answers.at(-1) ?? "",
				...(unanswered === undefined ? {} : { unanswered }),
				toolCalls,
				rollouts,
				metrics: metricsOf(rollouts, toolCalls, Date.now() - started),
				workdir,
				exec,
				...(seen === undefined ? {} : { world: seen }),
				models,
				effects: readEffects(join(base, "effects.log")),
				kills,
			};
		} catch (error) {
			failure = `run failed: ${(error as Error).message}`;
		}
		// Graders run while the computer is still up, so they can check its state.
		if (run !== undefined) {
			for (const grader of [...(suite.graders ?? []), ...(item.graders ?? [])]) {
				try {
					const { score, reason, costUsd } = await grader.grade(run);
					if (typeof score !== "number" || !(score >= 0 && score <= 1)) {
						throw new Error(`score ${score} is not from 0 to 1`);
					}
					grades.push({
						grader: grader.name,
						score,
						pass: score >= grader.passAt,
						weight: grader.weight,
						required: grader.required,
						...(reason === undefined ? {} : { reason }),
						...(costUsd === undefined ? {} : { costUsd }),
					});
				} catch (error) {
					failure = `grader ${grader.name} failed: ${(error as Error).message}`;
					break;
				}
			}
		}
	} finally {
		if (world !== undefined) await world.close().catch(() => {});
		else await host?.close().catch(() => {});
		await machine?.stop().catch(() => {});
		if (!keep) await rm(base, { recursive: true, force: true }).catch(() => {});
	}
	const toolCalls = run?.toolCalls ?? toolCallsOf(rollouts);
	const metrics = run?.metrics ?? metricsOf(rollouts, toolCalls, Date.now() - started);
	const tags = [...(item.tags ?? [])];
	const common = {
		schema: EVAL_RESULT_SCHEMA,
		case: item.id,
		sample,
		answer: answers.at(-1) ?? "",
		metrics,
		tags,
		...(drive === undefined ? {} : { kills }),
	} as const;
	if (failure !== undefined) {
		return { result: { ...common, status: "error", reward: null, grades, error: failure }, rollouts };
	}
	const weight = grades.reduce((total, grade) => total + grade.weight, 0);
	const reward =
		weight === 0
			? grades.every((grade) => grade.pass)
				? 1
				: 0
			: grades.reduce((total, grade) => total + grade.score * grade.weight, 0) / weight;
	const gating = grades.some((grade) => grade.required) ? grades.filter((grade) => grade.required) : grades;
	const status = gating.every((grade) => grade.pass) ? "pass" : "fail";
	return { result: { ...common, status, reward, grades }, rollouts };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The tool calls in rollouts, with their outputs, in order. */
export function toolCallsOf(rollouts: readonly Rollout[]): ToolCallRecord[] {
	const calls: ToolCallRecord[] = [];
	for (const [turn, rollout] of rollouts.entries()) {
		const outputs = new Map<string, { output: string; error: boolean }>();
		for (const item of rollout.response.output) {
			if (item.type === "function_call_output") {
				outputs.set(String(item.call_id), {
					output: String(item.output ?? ""),
					error: item.status === "incomplete",
				});
			}
		}
		for (const item of rollout.response.output) {
			if (item.type !== "function_call") continue;
			let args: Record<string, unknown> = {};
			try {
				args = JSON.parse(String(item.arguments ?? "{}"));
			} catch {}
			const result = outputs.get(String(item.call_id));
			calls.push({
				name: String(item.name),
				arguments: args,
				output: result?.output ?? "",
				error: result?.error ?? false,
				turn,
			});
		}
	}
	return calls;
}

function metricsOf(rollouts: readonly Rollout[], calls: readonly ToolCallRecord[], durationMs: number): SampleMetrics {
	const requests = rollouts.flatMap((rollout) => rollout.gbot.requests);
	const sum = (pick: (request: (typeof requests)[number]) => number) =>
		requests.reduce((total, request) => total + pick(request), 0);
	return {
		turns: rollouts.length,
		requests: requests.length,
		toolCalls: calls.length,
		toolErrors: calls.filter((call) => call.error).length,
		inputTokens: sum((request) => request.input_tokens + request.cache_read_tokens + request.cache_write_tokens),
		outputTokens: sum((request) => request.output_tokens),
		cacheReadTokens: sum((request) => request.cache_read_tokens),
		cacheWriteTokens: sum((request) => request.cache_write_tokens),
		costUsd: sum((request) => request.cost_usd ?? 0),
		durationMs,
		compactions: rollouts.filter((rollout) => rollout.gbot.compacted).length,
	};
}

const mean = (values: readonly number[]) =>
	values.length === 0 ? null : values.reduce((total, value) => total + value, 0) / values.length;

/** Aggregate sample results into a suite summary. */
export function summarize(
	suite: string,
	model: string,
	k: number,
	startedAt: Date,
	results: readonly SampleResult[],
): SuiteSummary {
	const graded = results.filter((result) => result.status !== "error");
	const byCase = new Map<string, SampleResult[]>();
	for (const result of results) byCase.set(result.case, [...(byCase.get(result.case) ?? []), result]);
	const perCase: CaseSummary[] = [...byCase].map(([id, samples]) => {
		const ok = samples.filter((sample) => sample.status !== "error");
		return {
			case: id,
			samples: samples.length,
			passed: samples.filter((sample) => sample.status === "pass").length,
			errors: samples.length - ok.length,
			meanReward: mean(ok.map((sample) => sample.reward as number)),
		};
	});
	const scored = perCase.filter((item) => item.errors < item.samples);
	const total = (pick: (metrics: SampleMetrics) => number) =>
		results.reduce((sum, result) => sum + pick(result.metrics), 0);
	const inputTokens = total((metrics) => metrics.inputTokens);
	return {
		schema: EVAL_RESULT_SCHEMA,
		suite,
		model,
		k,
		startedAt: startedAt.toISOString(),
		endedAt: new Date().toISOString(),
		cases: byCase.size,
		samples: results.length,
		errors: results.length - graded.length,
		meanReward: mean(graded.map((result) => result.reward as number)),
		passRate: mean(graded.map((result) => (result.status === "pass" ? 1 : 0))),
		passAtK: mean(scored.map((item) => (item.passed > 0 ? 1 : 0))),
		passHatK: mean(scored.map((item) => (item.passed === item.samples - item.errors ? 1 : 0))),
		costUsd: total((metrics) => metrics.costUsd),
		graderCostUsd: results.reduce(
			(sum, result) => sum + result.grades.reduce((cost, grade) => cost + (grade.costUsd ?? 0), 0),
			0,
		),
		inputTokens,
		outputTokens: total((metrics) => metrics.outputTokens),
		cacheHitRate: inputTokens === 0 ? null : total((metrics) => metrics.cacheReadTokens) / inputTokens,
		toolCalls: total((metrics) => metrics.toolCalls),
		toolErrors: total((metrics) => metrics.toolErrors),
		compactions: total((metrics) => metrics.compactions),
		meanDurationMs: mean(results.map((result) => result.metrics.durationMs)) ?? 0,
		perCase,
	};
}

const pct = (value: number | null) => (value === null ? "n/a" : `${Math.round(value * 1000) / 10}%`);
const num = (value: number | null) => (value === null ? "n/a" : value.toFixed(3));

/** A Markdown report: the summary, a row per case, and why each failed or errored sample did. */
export function report(summary: SuiteSummary, results: readonly SampleResult[]): string {
	const lines = [
		`# ${summary.suite}`,
		"",
		`${summary.model}${summary.variant === undefined ? "" : ` (variant ${summary.variant})`}, ${summary.cases} cases × k=${summary.k}, ${summary.startedAt}`,
		"",
		"| Metric | Value |",
		"| --- | --- |",
		`| Mean reward | ${num(summary.meanReward)} |`,
		`| Pass rate | ${pct(summary.passRate)} |`,
		`| pass@${summary.k} | ${pct(summary.passAtK)} |`,
		`| pass^${summary.k} | ${pct(summary.passHatK)} |`,
		`| Errors | ${summary.errors} of ${summary.samples} samples |`,
		`| Cost | $${summary.costUsd.toFixed(4)} |`,
		...(summary.chaos === undefined
			? []
			: [`| Kills (durability eval) | ${summary.chaos.kills}, seed ${summary.chaos.seed} |`]),
		...(summary.graderCostUsd > 0 ? [`| Grader cost (judges) | $${summary.graderCostUsd.toFixed(4)} |`] : []),
		`| Tokens in / out | ${summary.inputTokens} / ${summary.outputTokens} |`,
		`| Cache hit rate | ${pct(summary.cacheHitRate)} |`,
		`| Tool calls (errors) | ${summary.toolCalls} (${summary.toolErrors}) |`,
		`| Compactions | ${summary.compactions} |`,
		`| Mean time per sample | ${(summary.meanDurationMs / 1000).toFixed(1)} s |`,
		"",
		"| Case | Passed | Mean reward | Errors |",
		"| --- | --- | --- | --- |",
		...summary.perCase.map(
			(item) => `| ${item.case} | ${item.passed}/${item.samples} | ${num(item.meanReward)} | ${item.errors} |`,
		),
	];
	const bad = results.filter((result) => result.status !== "pass");
	if (bad.length > 0) {
		lines.push("", "## Failures", "");
		for (const result of bad) {
			const why =
				result.status === "error"
					? (result.error ?? "error")
					: result.grades
							.filter((grade) => !grade.pass)
							.map((grade) => `${grade.grader}: ${grade.reason ?? `score ${grade.score}`}`)
							.join("; ");
			lines.push(`- **${result.case}** (sample ${result.sample}, ${result.status}): ${why.replaceAll("\n", " ")}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

function safe(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

// NeMo Gym JSONL: a line per task with `responses_create_params.input`, plus fields its verifier reads.

/**
 * Cases from NeMo Gym input JSONL (text, or read from `path`). The user messages of `input` become the case's inputs,
 * sent one after another; developer and system messages are left out, since the agent has its own instructions. A
 * line's `expected_answer` is kept, and graded with `answerIncludes()` unless `graders` gives the graders for a line.
 */
export async function casesFromGym(
	source: { readonly path: string } | { readonly text: string },
	options: { readonly graders?: (line: Record<string, unknown>, index: number) => readonly Grader[] } = {},
): Promise<EvalCase[]> {
	const text = "path" in source ? await readFile(source.path, "utf8") : source.text;
	const cases: EvalCase[] = [];
	for (const [index, raw] of text.split("\n").entries()) {
		if (raw.trim() === "") continue;
		const line = JSON.parse(raw) as Record<string, unknown>;
		const params = line.responses_create_params as { input?: unknown } | undefined;
		const inputs = userTexts(params?.input);
		if (inputs.length === 0) throw new Error(`Gym line ${index + 1} has no user message`);
		const expected = typeof line.expected_answer === "string" ? line.expected_answer : undefined;
		const id =
			typeof line.gbot_case === "string"
				? line.gbot_case
				: typeof line.id === "string"
					? line.id
					: `gym-${index + 1}`;
		const graders = options.graders?.(line, index) ?? (expected === undefined ? [] : [answerIncludes(expected)]);
		cases.push({ id, input: inputs, graders, ...(expected === undefined ? {} : { expected }) });
	}
	return cases;
}

function userTexts(input: unknown): string[] {
	if (typeof input === "string") return [input];
	if (!Array.isArray(input)) return [];
	return input
		.filter((item) => item?.role === "user")
		.map((item) => {
			const content = item.content;
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return "";
			return content
				.map((part: { type?: string; text?: string }) =>
					part.type === "input_text" || part.type === "text" ? (part.text ?? "") : "",
				)
				.join("");
		})
		.filter((text) => text !== "");
}

/** The suite's cases as NeMo Gym input JSONL, one line per case, with `gbot_suite`, `gbot_case` and `expected_answer`. */
export function gymLines(suite: Suite): string {
	return suite.cases
		.map((item) => {
			const inputs = caseInputs(item);
			return `${JSON.stringify({
				responses_create_params: {
					input: inputs.map((text) => ({ role: "user", content: [{ type: "input_text", text }] })),
				},
				...(item.expected === undefined ? {} : { expected_answer: item.expected }),
				gbot_suite: suite.name,
				gbot_case: item.id,
			})}\n`;
		})
		.join("");
}
