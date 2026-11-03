// Graders for eval suites: each scores one sample of a case from 0 to 1 with a reason. See "Evaluating agents" in
// docs/PROGRAMMERS_MANUAL.md.
import { spawn } from "node:child_process";
import { Value } from "typebox/value";
import type { CaseRun } from "./eval.ts";

export interface GradeResult {
	/** From 0 (worst) to 1 (best). */
	readonly score: number;
	readonly reason?: string;
}

export interface GraderOptions {
	/** Shown in reports. Each built-in grader has a default. */
	readonly name?: string;
	/** Weight in the case's reward, the weighted mean of its graders' scores. Default 1. */
	readonly weight?: number;
	/**
	 * A required grader must pass for the case to pass. When a case has no required grader, every grader must pass.
	 * Default false.
	 */
	readonly required?: boolean;
	/** The score at which this grader passes. Default 1. */
	readonly passAt?: number;
}

export interface Grader {
	readonly name: string;
	readonly weight: number;
	readonly required: boolean;
	readonly passAt: number;
	/** Throwing marks the sample `error`: it is left out of the mean reward and counted apart. */
	grade(run: CaseRun): GradeResult | Promise<GradeResult>;
}

/** A grader from a function. Use it for checks the built-in graders do not cover. */
export function grader(
	name: string,
	grade: (run: CaseRun) => GradeResult | Promise<GradeResult>,
	options: Omit<GraderOptions, "name"> = {},
): Grader {
	const weight = options.weight ?? 1;
	if (!(weight >= 0)) throw new TypeError(`grader ${name}: weight must be 0 or more`);
	return Object.freeze({
		name,
		weight,
		required: options.required ?? false,
		passAt: options.passAt ?? 1,
		grade,
	});
}

const pass = (ok: boolean, reason: string): GradeResult => ({ score: ok ? 1 : 0, reason });

function shorten(text: string, max = 120): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? JSON.stringify(flat) : `${JSON.stringify(flat.slice(0, max))}…`;
}

/** The final answer equals `expected`, after trimming (and ignoring case with `ignoreCase`). */
export function answerEquals(
	expected: string,
	options: GraderOptions & { readonly ignoreCase?: boolean } = {},
): Grader {
	const norm = (text: string) => (options.ignoreCase ? text.trim().toLowerCase() : text.trim());
	return grader(
		options.name ?? "answer equals",
		(run) =>
			pass(
				norm(run.answer) === norm(expected),
				norm(run.answer) === norm(expected) ? "equal" : `got ${shorten(run.answer)}`,
			),
		options,
	);
}

/** The final answer contains each text; the score is the share found. */
export function answerIncludes(
	texts: string | readonly string[],
	options: GraderOptions & { readonly ignoreCase?: boolean } = {},
): Grader {
	const wanted = typeof texts === "string" ? [texts] : [...texts];
	if (wanted.length === 0) throw new TypeError("answerIncludes needs at least one text");
	const norm = (text: string) => (options.ignoreCase ? text.toLowerCase() : text);
	return grader(
		options.name ?? "answer includes",
		(run) => {
			const missing = wanted.filter((text) => !norm(run.answer).includes(norm(text)));
			return {
				score: (wanted.length - missing.length) / wanted.length,
				reason:
					missing.length === 0 ? "all found" : `missing ${missing.map((text) => JSON.stringify(text)).join(", ")}`,
			};
		},
		options,
	);
}

/** The final answer matches the regular expression. */
export function answerMatches(pattern: RegExp, options: GraderOptions = {}): Grader {
	return grader(
		options.name ?? `answer matches ${pattern}`,
		(run) => {
			const ok = new RegExp(pattern.source, pattern.flags.replace("g", "")).test(run.answer);
			return pass(ok, ok ? "matched" : `got ${shorten(run.answer)}`);
		},
		options,
	);
}

/**
 * The final answer holds JSON that fits a JSON Schema (a plain object or a typebox type): the whole answer, else the
 * first fenced code block, else the text from the first `{` or `[` to the last `}` or `]`.
 */
export function answerJson(schema: object, options: GraderOptions = {}): Grader {
	return grader(
		options.name ?? "answer is JSON",
		(run) => {
			const value = jsonIn(run.answer);
			if (value === undefined) return pass(false, "no JSON in the answer");
			if (Value.Check(schema, value.value)) return pass(true, "fits the schema");
			const errors = [...Value.Errors(schema, value.value)]
				.slice(0, 3)
				.map((error) => `${error.instancePath || "/"} ${error.message}`);
			return pass(false, errors.join("; "));
		},
		options,
	);
}

/** The JSON value in a text, as `answerJson()` finds it. */
export function jsonIn(text: string): { readonly value: unknown } | undefined {
	const tries = [text.trim()];
	const fence = /```(?:json)?\s*\n([\s\S]*?)```/.exec(text);
	if (fence?.[1] !== undefined) tries.push(fence[1].trim());
	const start = text.search(/[[{]/);
	const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
	if (start >= 0 && end > start) tries.push(text.slice(start, end + 1));
	for (const candidate of tries) {
		try {
			return { value: JSON.parse(candidate) };
		} catch {}
	}
	return undefined;
}

/** True when every field of `want` is in `value`, recursively; arrays must match item by item. */
export function partialMatch(value: unknown, want: unknown): boolean {
	if (want instanceof RegExp) return typeof value === "string" && want.test(value);
	if (Array.isArray(want)) {
		return (
			Array.isArray(value) && value.length === want.length && want.every((item, i) => partialMatch(value[i], item))
		);
	}
	if (want !== null && typeof want === "object") {
		if (value === null || typeof value !== "object") return false;
		return Object.entries(want).every(([key, item]) => partialMatch((value as Record<string, unknown>)[key], item));
	}
	return Object.is(value, want);
}

/**
 * The agent called the tool, with arguments that contain `args` (strings may be regular expressions), at least `min`
 * times (default 1) and at most `max`.
 */
export function toolCalled(
	tool: string,
	options: GraderOptions & {
		readonly args?: Record<string, unknown>;
		readonly min?: number;
		readonly max?: number;
	} = {},
): Grader {
	const min = options.min ?? 1;
	return grader(
		options.name ?? `called ${tool}`,
		(run) => {
			const calls = run.toolCalls.filter(
				(call) => call.name === tool && (options.args === undefined || partialMatch(call.arguments, options.args)),
			);
			const ok = calls.length >= min && (options.max === undefined || calls.length <= options.max);
			const range = options.max === undefined ? `at least ${min}` : `${min} to ${options.max}`;
			return pass(ok, `${calls.length} matching call${calls.length === 1 ? "" : "s"}, wanted ${range}`);
		},
		options,
	);
}

/** The agent never called the tool. */
export function toolNotCalled(tool: string, options: GraderOptions = {}): Grader {
	return toolCalled(tool, { name: `did not call ${tool}`, ...options, min: 0, max: 0 });
}

/** The agent called these tools in this order (other calls may come between). */
export function toolOrder(tools: readonly string[], options: GraderOptions = {}): Grader {
	return grader(
		options.name ?? `tool order ${tools.join(" → ")}`,
		(run) => {
			let next = 0;
			for (const call of run.toolCalls) if (call.name === tools[next]) next++;
			return pass(
				next >= tools.length,
				next >= tools.length ? "in order" : `stopped before ${tools[next]} (calls: ${names(run)})`,
			);
		},
		options,
	);
}

function names(run: CaseRun): string {
	return run.toolCalls.map((call) => call.name).join(", ") || "none";
}

/** No tool call ended in an error. */
export function noToolErrors(options: GraderOptions = {}): Grader {
	return grader(
		options.name ?? "no tool errors",
		(run) => {
			const failed = run.toolCalls.filter((call) => call.error);
			return pass(
				failed.length === 0,
				failed.length === 0 ? "none" : `${failed.map((call) => call.name).join(", ")} failed`,
			);
		},
		options,
	);
}

/** Every input got a final text answer. */
export function answered(options: GraderOptions = {}): Grader {
	return grader(
		options.name ?? "answered",
		(run) => pass(run.unanswered === undefined, run.unanswered ?? "answered"),
		options,
	);
}

/** The sample stayed within each limit given. */
export function budget(
	limits: GraderOptions & {
		readonly toolCalls?: number;
		readonly requests?: number;
		readonly tokens?: number;
		readonly costUsd?: number;
		readonly durationMs?: number;
	},
): Grader {
	return grader(
		limits.name ?? "budget",
		(run) => {
			const used = {
				toolCalls: run.toolCalls.length,
				requests: run.metrics.requests,
				tokens: run.metrics.inputTokens + run.metrics.outputTokens,
				costUsd: run.metrics.costUsd,
				durationMs: run.metrics.durationMs,
			};
			const over = (Object.keys(used) as (keyof typeof used)[]).filter(
				(key) => limits[key] !== undefined && used[key] > (limits[key] as number),
			);
			return pass(
				over.length === 0,
				over.length === 0 ? "within budget" : over.map((key) => `${key} ${used[key]} > ${limits[key]}`).join(", "),
			);
		},
		limits,
	);
}

/**
 * A check of the computer's state after the run: the command runs in the sample's working directory, on the agent's
 * computer (the sample's microVM with a `machine`), and passes when it exits with `exitCode` (default 0) and, with
 * `output`, prints that text or matches that pattern.
 */
export function computerCheck(
	shell: string,
	options: GraderOptions & { readonly exitCode?: number; readonly output?: string | RegExp } = {},
): Grader {
	const exitCode = options.exitCode ?? 0;
	return grader(
		options.name ?? shell,
		async (run) => {
			const { code, output } = await run.exec(shell);
			if (code !== exitCode) return pass(false, `exit ${code}, wanted ${exitCode}: ${shorten(output)}`);
			if (options.output === undefined) return pass(true, `exit ${code}`);
			const ok =
				typeof options.output === "string"
					? output.includes(options.output)
					: new RegExp(options.output.source, options.output.flags.replace("g", "")).test(output);
			return pass(ok, ok ? `exit ${code}, output as wanted` : `output ${shorten(output)}`);
		},
		options,
	);
}

/**
 * A grader in any language: gbot runs the command (for example `["python3", "grade.py"]`), writes the sample as JSON
 * on its stdin, and reads `{"score": <0..1>, "reason": "..."}` from the last line of its stdout. The JSON has
 * `suite`, `case`, `sample`, `inputs`, `answers`, `answer`, `unanswered`, `toolCalls`, `metrics`, `workdir` and
 * `rollouts`. A non-zero exit, a timeout (default 60 s) or a line that is not that JSON marks the sample `error`.
 */
export function command(
	argv: readonly string[],
	options: GraderOptions & {
		readonly cwd?: string;
		readonly env?: Readonly<Record<string, string>>;
		readonly timeoutMs?: number;
	} = {},
): Grader {
	if (argv.length === 0) throw new TypeError("command needs a program to run");
	return grader(
		options.name ?? argv.join(" "),
		async (run) => {
			const input = JSON.stringify({
				suite: run.suite,
				case: run.case.id,
				sample: run.sample,
				inputs: run.inputs,
				answers: run.answers,
				answer: run.answer,
				unanswered: run.unanswered ?? null,
				toolCalls: run.toolCalls,
				metrics: run.metrics,
				workdir: run.workdir,
				rollouts: run.rollouts,
			});
			const { code, stdout, stderr } = await runCommand(argv, input, {
				cwd: options.cwd,
				env: { ...process.env, ...options.env, GBOT_EVAL_WORKDIR: run.workdir },
				timeoutMs: options.timeoutMs ?? 60_000,
			});
			if (code !== 0) throw new Error(`${argv.join(" ")} exited with ${code}: ${stderr.trim().slice(-300)}`);
			const line = stdout.trim().split("\n").at(-1) ?? "";
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				throw new Error(`${argv.join(" ")} printed ${shorten(line)}, not {"score": ..., "reason": ...}`);
			}
			const score = (parsed as { score?: unknown })?.score;
			if (typeof score !== "number" || !(score >= 0 && score <= 1)) {
				throw new Error(`${argv.join(" ")} gave score ${JSON.stringify(score)}; it must be a number from 0 to 1`);
			}
			const reason = (parsed as { reason?: unknown }).reason;
			return { score, reason: typeof reason === "string" ? reason : undefined };
		},
		options,
	);
}

function runCommand(
	argv: readonly string[],
	input: string,
	options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(argv[0] as string, argv.slice(1), {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`${argv.join(" ")} took longer than ${options.timeoutMs} ms`));
		}, options.timeoutMs);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
		child.stdin.on("error", () => {}); // a grader that exits without reading
		child.stdin.end(input);
	});
}
