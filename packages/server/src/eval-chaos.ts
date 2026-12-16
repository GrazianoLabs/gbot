// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Durability evals: run each sample in a child process and SIGKILL it at random points (right after a storage commit
// or a recorded side effect), restart it on the same storage until it finishes, then grade as usual, with
// `effectsOnce()` to check no side effect happened twice. See "Durability evals" in docs/PROGRAMMERS_MANUAL.md.
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";
import { type RunSuiteOptions, runSuite, type Suite, type SuiteRun } from "./eval.ts";
import type { ChaosChild } from "./eval-chaos-child.ts";

// The child is a .ts file in the repository and a .js file in the built package.
const CHILD = fileURLToPath(new URL(`./eval-chaos-child${extname(import.meta.url)}`, import.meta.url));

export interface ChaosOptions extends Omit<RunSuiteOptions, "models" | "drive" | "variant"> {
	/** Kills per sample. Default 3. */
	readonly kills?: number;
	/**
	 * Kill points are drawn from 1 to this many events (commits and recorded effects) after each start. Default 30; a
	 * point past the end of the run lets it finish, so a sample may be killed fewer times.
	 */
	readonly events?: number;
	/** Seeds the kill points, so a run can be repeated. Default: random, and printed in the summary as `chaosSeed`. */
	readonly seed?: number;
	/** Use the suite module's `fauxModels()`; otherwise Claude, with ANTHROPIC_API_KEY. */
	readonly faux?: boolean;
	/** Only to grade (judges): the models in this process. Default: the same choice as the agent's. */
	readonly models?: Models;
}

export interface ChaosRun extends SuiteRun {
	readonly seed: number;
	/** Kills that happened, over all samples. */
	readonly kills: number;
}

/**
 * Run a suite module (a file that exports a `defineSuite()` suite) as a durability eval. Each sample's messages run in
 * a child process that is killed `kills` times at random events and restarted on the same storage; the runner then
 * reads the answers back and grades them like any other run. Suites with `world`, `machine` or `computer` are not
 * supported yet: the agent's computer is the sample's working directory on this machine.
 */
export async function runChaos(modulePath: string, options: ChaosOptions = {}): Promise<ChaosRun> {
	const module = resolve(modulePath);
	const loaded = (await import(pathToFileURL(module).href)) as {
		default?: Suite;
		suite?: Suite;
		fauxModels?: () => { models: Models; model?: ModelRef };
	};
	const suite = loaded.default ?? loaded.suite;
	if (suite === undefined) throw new Error(`${modulePath} must export a suite made with defineSuite()`);
	if (suite.world !== undefined || suite.machine !== undefined || suite.computer !== undefined) {
		throw new Error(`suite ${suite.name}: durability evals do not support world, machine or computer yet`);
	}
	const kills = options.kills ?? 3;
	if (!(Number.isInteger(kills) && kills >= 0)) throw new TypeError("kills must be a whole number, 0 or more");
	const events = options.events ?? 30;
	if (!(Number.isInteger(events) && events >= 1)) throw new TypeError("events must be a whole number, 1 or more");
	const seed = options.seed ?? Math.floor(Math.random() * 2 ** 31);
	const faux = options.faux === true;
	const fauxChoice = faux ? loaded.fauxModels?.() : undefined;
	if (faux && fauxChoice === undefined) throw new Error(`${modulePath} exports no fauxModels() for an offline run`);
	const models = options.models ?? fauxChoice?.models ?? (await import("./serve.ts")).anthropicModels();
	const model = options.model ?? fauxChoice?.model;
	let total = 0;

	const drive: NonNullable<RunSuiteOptions["drive"]> = async ({ case: item, sample, dir, timeoutMs }) => {
		await mkdir(join(dir, "work"), { recursive: true });
		const random = mulberry32(seed ^ hash(`${item.id}#${sample}`));
		let killed = 0;
		const started = Date.now();
		for (;;) {
			const left = timeoutMs - (Date.now() - started);
			if (left <= 0) throw new Error(`timed out after ${timeoutMs} ms and ${killed} kills`);
			const killAt = killed < kills ? 1 + Math.floor(random() * events) : 0;
			const child: ChaosChild = {
				module,
				case: item.id,
				dir,
				killAt,
				faux,
				...(model === undefined ? {} : { model }),
			};
			const outcome = await runChild(child, left);
			if (outcome === "killed") {
				killed += 1;
				continue;
			}
			// It finished before its kill point, or ran with none.
			total += killed;
			return { kills: killed };
		}
	};

	const run = await runSuite(suite, {
		...options,
		models,
		...(model === undefined ? {} : { model }),
		drive,
		chaosSeed: seed,
	});
	return { ...run, seed, kills: total };
}

function runChild(job: ChaosChild, timeoutMs: number): Promise<"killed" | "done"> {
	return new Promise((resolvePromise, reject) => {
		const proc = spawn(process.execPath, [CHILD, JSON.stringify(job)], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, NODE_NO_WARNINGS: "1" },
		});
		let out = "";
		let err = "";
		proc.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
		});
		proc.stderr.on("data", (chunk: Buffer) => {
			err += chunk.toString();
		});
		const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
		proc.on("exit", (code, signal) => {
			clearTimeout(timer);
			if (signal === "SIGKILL" && out.includes("KILLED")) resolvePromise("killed");
			else if (code === 0 && out.includes("EVENTS")) resolvePromise("done");
			else reject(new Error(`the sample's process failed (${signal ?? `exit ${code}`}): ${err.trim().slice(-500)}`));
		});
	});
}

/** A small seeded random number generator, from 0 to 1. */
function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function hash(text: string): number {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
	return h >>> 0;
}
