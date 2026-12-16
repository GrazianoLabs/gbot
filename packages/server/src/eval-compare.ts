// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Regression gates and variants for eval suites: compare a run with a saved baseline and fail on a drop, and run one
// suite over several variants (model, instructions, tools) side by side. See "Baselines and variants" in
// docs/PROGRAMMERS_MANUAL.md.
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { AgentDefinition } from "@gbot/sdk";
import { type RunSuiteOptions, runSuite, type Suite, type SuiteRun, type SuiteSummary } from "./eval.ts";

/** What a variant changes in the suite's agent. */
export type Variant = Partial<Pick<AgentDefinition, "model" | "instructions" | "tools" | "extensions">>;

/** The suite's agent with a variant's changes. */
export function applyVariant(agent: AgentDefinition, variant: Variant): AgentDefinition {
	return Object.freeze({ ...agent, ...variant });
}

/**
 * A variant by name: one of the suite's `variants`, else a model, such as `claude-sonnet-5-5` (Anthropic) or
 * `<provider>/<model>`.
 */
export function resolveVariant(suite: Suite, name: string): Variant {
	const named = suite.variants?.[name];
	if (named !== undefined) return named;
	if (name === "" || /\s/.test(name)) throw new Error(`no variant named ${JSON.stringify(name)}`);
	const slash = name.indexOf("/");
	const model: ModelRef =
		slash === -1
			? { provider: "anthropic", modelId: name }
			: { provider: name.slice(0, slash), modelId: name.slice(slash + 1) };
	return { model };
}

export interface MatrixRun {
	readonly variants: readonly { readonly name: string; readonly run: SuiteRun }[];
	/** Side by side: a column per variant. */
	readonly report: string;
	/** The matrix directory, when `outDir` was given: a run directory per variant and `matrix.md`. */
	readonly dir?: string;
}

/**
 * Run the suite once per variant (names from `suite.variants`, or models, as `resolveVariant()` reads them), each a
 * full run with its own results, and report them side by side. Variants run one after another; `model` applies first,
 * so a variant that sets no model keeps it.
 */
export async function runVariants(
	suite: Suite,
	names: readonly string[],
	options: Omit<RunSuiteOptions, "variant">,
): Promise<MatrixRun> {
	if (names.length === 0) throw new Error("runVariants needs at least one variant");
	const startedAt = new Date();
	const dir =
		options.outDir === undefined
			? undefined
			: resolve(options.outDir, `${safe(suite.name)}-matrix-${startedAt.toISOString().replace(/[:.]/g, "-")}`);
	const variants: { name: string; run: SuiteRun }[] = [];
	for (const name of names) {
		const variant = resolveVariant(suite, name);
		const run = await runSuite(suite, {
			...options,
			variant: { name, ...variant },
			...(dir === undefined ? {} : { outDir: join(dir, safe(name)) }),
		});
		variants.push({ name, run });
	}
	const report = matrixReport(variants);
	if (dir !== undefined) {
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "matrix.md"), report);
	}
	return { variants, report, ...(dir === undefined ? {} : { dir }) };
}

const pct = (value: number | null) => (value === null ? "n/a" : `${Math.round(value * 1000) / 10}%`);
const num = (value: number | null) => (value === null ? "n/a" : value.toFixed(3));

/** The variants' summaries side by side, and each case's passes per variant. */
export function matrixReport(variants: readonly { readonly name: string; readonly run: SuiteRun }[]): string {
	const summaries = variants.map((item) => item.run.summary);
	const first = summaries[0] as SuiteSummary;
	const row = (label: string, pick: (summary: SuiteSummary) => string) =>
		`| ${label} | ${summaries.map(pick).join(" | ")} |`;
	const lines = [
		`# ${first.suite}: ${variants.length} variants`,
		"",
		`| Metric | ${variants.map((item) => item.name).join(" | ")} |`,
		`| --- |${variants.map(() => " --- |").join("")}`,
		row("Model", (summary) => summary.model),
		row("Mean reward", (summary) => num(summary.meanReward)),
		row("Pass rate", (summary) => pct(summary.passRate)),
		row(`pass@${first.k}`, (summary) => pct(summary.passAtK)),
		row(`pass^${first.k}`, (summary) => pct(summary.passHatK)),
		row("Errors", (summary) => `${summary.errors}/${summary.samples}`),
		row("Cost", (summary) => `$${summary.costUsd.toFixed(4)}`),
		row("Tokens in / out", (summary) => `${summary.inputTokens} / ${summary.outputTokens}`),
		row("Tool calls", (summary) => String(summary.toolCalls)),
		row("Mean time per sample", (summary) => `${(summary.meanDurationMs / 1000).toFixed(1)} s`),
		"",
		`| Case | ${variants.map((item) => item.name).join(" | ")} |`,
		`| --- |${variants.map(() => " --- |").join("")}`,
	];
	const cases = [...new Set(summaries.flatMap((summary) => summary.perCase.map((item) => item.case)))];
	for (const id of cases) {
		const cells = summaries.map((summary) => {
			const item = summary.perCase.find((entry) => entry.case === id);
			return item === undefined ? "–" : `${item.passed}/${item.samples} (${num(item.meanReward)})`;
		});
		lines.push(`| ${id} | ${cells.join(" | ")} |`);
	}
	return `${lines.join("\n")}\n`;
}

/** A run's summary: `summary.json` in a run directory, or a summary file such as a committed baseline. */
export async function loadSummary(path: string): Promise<SuiteSummary> {
	const file = (await stat(path)).isDirectory() ? join(path, "summary.json") : path;
	const summary = JSON.parse(await readFile(file, "utf8")) as SuiteSummary;
	if (summary.schema !== "gbot-eval/1" || !Array.isArray(summary.perCase)) {
		throw new Error(`${file} is not a gbot-eval/1 summary`);
	}
	return summary;
}

export interface Comparison {
	/** False when the mean reward or the pass rate fell by more than `maxDrop`, or errors appeared. */
	readonly ok: boolean;
	/** Why it is not ok, one line each. */
	readonly drops: readonly string[];
	/** The changes per metric and per case, in Markdown. */
	readonly report: string;
}

/**
 * Compare a run with a baseline: fails when the mean reward or the pass rate fell by more than `maxDrop` (default
 * 0.05, an absolute share), or when samples errored that did not before. Changes per case are shown, and a case whose
 * mean reward fell by more than `maxDrop` is named, but only the suite's totals gate.
 */
export function compareSummaries(
	baseline: SuiteSummary,
	current: SuiteSummary,
	options: { readonly maxDrop?: number } = {},
): Comparison {
	const maxDrop = options.maxDrop ?? 0.05;
	if (!(maxDrop >= 0 && maxDrop <= 1)) throw new TypeError("maxDrop must be from 0 to 1");
	const drops: string[] = [];
	const delta = (before: number | null, after: number | null) =>
		before === null || after === null ? "n/a" : `${after - before >= 0 ? "+" : ""}${(after - before).toFixed(3)}`;
	const gate = (label: string, before: number | null, after: number | null) => {
		if (before !== null && after !== null && before - after > maxDrop + 1e-9) {
			drops.push(`${label} fell from ${num(before)} to ${num(after)} (more than ${maxDrop})`);
		}
	};
	gate("mean reward", baseline.meanReward, current.meanReward);
	gate("pass rate", baseline.passRate, current.passRate);
	const errorRate = (summary: SuiteSummary) => (summary.samples === 0 ? 0 : summary.errors / summary.samples);
	if (errorRate(current) > errorRate(baseline)) {
		drops.push(`errors rose from ${baseline.errors}/${baseline.samples} to ${current.errors}/${current.samples}`);
	}
	const lines = [
		`# ${current.suite}: ${baseline.model} (baseline) → ${current.model}`,
		"",
		"| Metric | Baseline | Run | Change |",
		"| --- | --- | --- | --- |",
		`| Mean reward | ${num(baseline.meanReward)} | ${num(current.meanReward)} | ${delta(baseline.meanReward, current.meanReward)} |`,
		`| Pass rate | ${pct(baseline.passRate)} | ${pct(current.passRate)} | ${delta(baseline.passRate, current.passRate)} |`,
		`| pass@k | ${pct(baseline.passAtK)} | ${pct(current.passAtK)} | ${delta(baseline.passAtK, current.passAtK)} |`,
		`| Errors | ${baseline.errors}/${baseline.samples} | ${current.errors}/${current.samples} | |`,
		`| Cost | $${baseline.costUsd.toFixed(4)} | $${current.costUsd.toFixed(4)} | ${delta(baseline.costUsd, current.costUsd)} |`,
		"",
		"| Case | Baseline | Run | Change |",
		"| --- | --- | --- | --- |",
	];
	const cases = [...new Set([...baseline.perCase, ...current.perCase].map((item) => item.case))];
	for (const id of cases) {
		const before = baseline.perCase.find((item) => item.case === id);
		const after = current.perCase.find((item) => item.case === id);
		const cell = (item: typeof before) =>
			item === undefined ? "–" : `${item.passed}/${item.samples} (${num(item.meanReward)})`;
		const change = delta(before?.meanReward ?? null, after?.meanReward ?? null);
		const fell =
			before?.meanReward != null &&
			after?.meanReward != null &&
			before.meanReward - after.meanReward > maxDrop + 1e-9;
		lines.push(`| ${id} | ${cell(before)} | ${cell(after)} | ${change}${fell ? " ▼" : ""} |`);
	}
	lines.push("", drops.length === 0 ? "No regression." : `Regression: ${drops.join("; ")}.`);
	return { ok: drops.length === 0, drops, report: `${lines.join("\n")}\n` };
}

function safe(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]/g, "_");
}
