// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Side effects an eval can count: a tool calls `recordEffect(key)` when it does something that must happen once, such
// as sending an invoice. In an eval sample the key is appended to the sample's ledger, which survives a killed
// process, and `effectsOnce()` fails a key recorded twice. Outside an eval it does nothing. See "Durability evals" in
// docs/PROGRAMMERS_MANUAL.md.
import { appendFileSync, readFileSync } from "node:fs";

/** The ledger file of the running sample, set by the chaos runner in the process that runs the agent. */
export const LEDGER_ENV = "GBOT_EVAL_LEDGER";

/** Hooks for the chaos runner's child process: called after each recorded effect, so it can be killed right there. */
export const effectHooks: { afterEffect?: (key: string) => void } = {};

/**
 * Record that a side effect happened, with a key that names it (`invoice:ann`, or `charge:<taskId>`). The write is
 * synchronous, so the record is on disk before a crash can follow.
 */
export function recordEffect(key: string): void {
	if (/[\r\n]/.test(key)) throw new TypeError("an effect key cannot contain a newline");
	const ledger = process.env[LEDGER_ENV];
	if (ledger === undefined || ledger === "") return;
	appendFileSync(ledger, `${key}\n`);
	effectHooks.afterEffect?.(key);
}

/** Whether an effect with this key was recorded in this sample already: for a tool that must not repeat itself. */
export function effectRecorded(key: string): boolean {
	return readEffects(process.env[LEDGER_ENV]).includes(key);
}

/** The keys in a ledger file, in order; none when it does not exist. */
export function readEffects(path: string | undefined): string[] {
	if (path === undefined || path === "") return [];
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => line !== "");
	} catch {
		return [];
	}
}
