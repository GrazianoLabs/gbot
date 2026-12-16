// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type CaseRun,
	effectRecorded,
	effectsOnce,
	LEDGER_ENV,
	readEffects,
	recordEffect,
	runChaos,
} from "../src/index.ts";

describe("effects", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-effects-"));
	});
	afterEach(async () => {
		delete process.env[LEDGER_ENV];
		await rm(dir, { recursive: true, force: true });
	});

	it("records to the ledger only in an eval", () => {
		recordEffect("nowhere");
		expect(effectRecorded("nowhere")).toBe(false);
		process.env[LEDGER_ENV] = join(dir, "effects.log");
		recordEffect("a");
		recordEffect("b");
		recordEffect("a");
		expect(readEffects(process.env[LEDGER_ENV])).toEqual(["a", "b", "a"]);
		expect(effectRecorded("b")).toBe(true);
		expect(() => recordEffect("two\nlines")).toThrow(/newline/);
	});

	it("effectsOnce fails a key recorded twice, and too few effects", async () => {
		const run = (effects: string[]) => ({ effects, kills: 2 }) as unknown as CaseRun;
		const grader = effectsOnce({ min: 1 });
		expect(await grader.grade(run(["x", "y"]))).toEqual({ score: 1, reason: "2 effects, each once (2 kills)" });
		expect(await grader.grade(run(["x", "x", "y"]))).toEqual({
			score: 0,
			reason: "done more than once: x ×2 (2 kills)",
		});
		expect((await grader.grade(run([]))).score).toBe(0);
	});
});

describe("runChaos", () => {
	it("refuses suites it cannot run in a child process", async () => {
		await expect(runChaos(join(import.meta.dirname, "fixtures", "world-suite.ts"), { faux: true })).rejects.toThrow(
			/do not support world, machine or computer/,
		);
	});
});
