// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Model sweeps: several suites, each run on several variants (usually models), in one report, with an optional gate
// that a candidate does not fall behind a baseline on any suite. This is how a fine-tuned model is compared with the
// model it started from and with a hosted one. See "Comparing models across suites" in docs/PROGRAMMERS_MANUAL.md.
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type RunSuiteOptions, runSuite, type Suite, type SuiteRun, type SuiteSummary } from "./eval.ts";
import { type Comparison, compareSummaries, type MatrixRun, matrixReport, resolveVariant } from "./eval-compare.ts";

export interface SweepGate {
	/** The variant the candidate must not fall behind, such as the base model. */
	readonly baseline: string;
	/** The variant under test, such as the fine-tuned model. */
	readonly candidate: string;
	/** The largest drop in mean reward or pass rate allowed on any suite, an absolute share. Default 0.05. */
	readonly maxDrop?: number;
}

export interface SweepOptions extends Omit<RunSuiteOptions, "variant" | "outDir"> {
	/** Write each suite's matrix and `sweep.md` to a new directory under this one. */
	readonly outDir?: string;
	readonly gate?: SweepGate;
	/**
	 * Runs before each variant's suites, such as to serve that variant's model on a server that holds one model at a
	 * time (`gbot eval sweep --before-variant`).
	 */
	readonly beforeVariant?: (name: string) => void | Promise<void>;
}

export interface SweepRun {
	readonly suites: readonly { readonly suite: string; readonly matrix: MatrixRun }[];
	/** One comparison per suite, when there is a gate. */
	readonly comparisons?: readonly { readonly suite: string; readonly comparison: Comparison }[];
	/** True when there is no gate, or the candidate fell behind the baseline on no suite. */
	readonly ok: boolean;
	readonly report: string;
	readonly dir?: string;
}

const pct = (value: number | null) => (value === null ? "n/a" : `${Math.round(value * 1000) / 10}%`);
const num = (value: number | null) => (value === null ? "n/a" : value.toFixed(3));

/**
 * Run every suite on every variant (`resolveVariant()` names: the suite's own variants, or models such as
 * `claude-haiku-5-5` and `local/qwen3.5-9b`), one variant after another, and report them together. With a `gate`, each
 * suite's candidate run is compared with its baseline run as `gbot eval compare` would.
 */
export async function runSweep(
	suites: readonly Suite[],
	variants: readonly string[],
	options: SweepOptions,
): Promise<SweepRun> {
	if (suites.length === 0) throw new Error("runSweep needs at least one suite");
	if (variants.length === 0) throw new Error("runSweep needs at least one variant");
	const { gate, outDir, beforeVariant: _hook, ...common } = options;
	if (gate !== undefined) {
		for (const name of [gate.baseline, gate.candidate]) {
			if (!variants.includes(name)) throw new Error(`the gate's ${name} is not one of the variants`);
		}
	}
	const dir =
		outDir === undefined ? undefined : resolve(outDir, `sweep-${new Date().toISOString().replace(/[:.]/g, "-")}`);
	// Variant by variant, so a hook can swap the served model once per variant rather than once per suite.
	const bySuite = suites.map(() => [] as { name: string; run: SuiteRun }[]);
	for (const name of variants) {
		await options.beforeVariant?.(name);
		for (const [index, suite] of suites.entries()) {
			const run = await runSuite(suite, {
				...common,
				variant: { name, ...resolveVariant(suite, name) },
				...(dir === undefined ? {} : { outDir: join(dir, safe(suite.name), safe(name)) }),
			});
			bySuite[index]?.push({ name, run });
		}
	}
	const runs: { suite: string; matrix: MatrixRun }[] = [];
	for (const [index, suite] of suites.entries()) {
		const variantsRun = bySuite[index] ?? [];
		const report = matrixReport(variantsRun);
		const matrixDir = dir === undefined ? undefined : join(dir, safe(suite.name));
		if (matrixDir !== undefined) {
			await mkdir(matrixDir, { recursive: true });
			await writeFile(join(matrixDir, "matrix.md"), report);
		}
		runs.push({
			suite: suite.name,
			matrix: { variants: variantsRun, report, ...(matrixDir === undefined ? {} : { dir: matrixDir }) },
		});
	}
	const comparisons =
		gate === undefined
			? undefined
			: runs.map(({ suite, matrix }) => {
					const pick = (name: string) =>
						(matrix.variants.find((item) => item.name === name) as { run: { summary: SuiteSummary } }).run
							.summary;
					return {
						suite,
						comparison: compareSummaries(pick(gate.baseline), pick(gate.candidate), {
							...(gate.maxDrop === undefined ? {} : { maxDrop: gate.maxDrop }),
						}),
					};
				});
	const ok = comparisons === undefined || comparisons.every((item) => item.comparison.ok);
	const report = sweepReport(runs, variants, gate, comparisons);
	if (dir !== undefined) {
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "sweep.md"), report);
	}
	return {
		suites: runs,
		...(comparisons === undefined ? {} : { comparisons }),
		ok,
		report,
		...(dir === undefined ? {} : { dir }),
	};
}

/** The sweep as Markdown: mean reward, pass rate and cost per suite and variant, then the gate's verdict per suite. */
export function sweepReport(
	runs: readonly { readonly suite: string; readonly matrix: MatrixRun }[],
	variants: readonly string[],
	gate?: SweepGate,
	comparisons?: readonly { readonly suite: string; readonly comparison: Comparison }[],
): string {
	const summary = (matrix: MatrixRun, name: string) => matrix.variants.find((item) => item.name === name)?.run.summary;
	const table = (title: string, cell: (s: SuiteSummary) => string) => [
		`## ${title}`,
		"",
		`| Suite | ${variants.join(" | ")} |`,
		`| --- |${variants.map(() => " --- |").join("")}`,
		...runs.map(({ suite, matrix }) => {
			const cells = variants.map((name) => {
				const s = summary(matrix, name);
				return s === undefined ? "–" : cell(s);
			});
			return `| ${suite} | ${cells.join(" | ")} |`;
		}),
		"",
	];
	const lines = [
		`# Sweep: ${runs.length} suites, ${variants.length} variants`,
		"",
		...table("Mean reward", (s) => num(s.meanReward)),
		...table("Pass rate", (s) => `${pct(s.passRate)} (pass^${s.k} ${pct(s.passHatK)})`),
		...table("Cost and errors", (s) => `$${s.costUsd.toFixed(4)}, ${s.errors}/${s.samples} errors`),
	];
	if (gate !== undefined && comparisons !== undefined) {
		const ok = comparisons.every((item) => item.comparison.ok);
		lines.push(
			`## Gate: ${gate.candidate} against ${gate.baseline}`,
			"",
			ok
				? `Passed: ${gate.candidate} fell behind ${gate.baseline} by more than ${gate.maxDrop ?? 0.05} on no suite.`
				: `Failed on ${comparisons.filter((item) => !item.comparison.ok).length} of ${comparisons.length} suites.`,
			"",
			"| Suite | Verdict |",
			"| --- | --- |",
			...comparisons.map(
				({ suite, comparison }) => `| ${suite} | ${comparison.ok ? "ok" : comparison.drops.join("; ")} |`,
			),
			"",
		);
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

function safe(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]/g, "_");
}
