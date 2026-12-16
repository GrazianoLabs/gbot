// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { localDaemon } from "@earendil-works/pi-env";
import type { MicroVm } from "./microvm.ts";

export interface TestVmOptions {
	/** Directory on this machine that plays the machine's disk: conversations get working directories under it. */
	readonly root: string;
	readonly name?: string;
	/** Whether it can be saved with `suspend()`, as a Firecracker VM can; default true. */
	readonly snapshots?: boolean;
}

/** A `MicroVm` stand-in that counts its boots, shutdowns, saves and restores. */
export interface TestVm extends MicroVm {
	/** Every start: cold boots and restores. */
	readonly starts: number;
	readonly stops: number;
	readonly suspends: number;
	readonly restores: number;
	/** Whether a saved machine waits for the next `start()`. */
	readonly saved: boolean;
	/** Make the next restore fail, as a mismatched snapshot would, so `start()` boots cold instead. */
	failNextRestore(): void;
	/** Make the next `suspend()` unable to save, as a full disk would, so it stops the machine instead. */
	failNextSuspend(): void;
}

/**
 * Stands in for a microVM where there is no KVM, such as CI: the same pi-env daemon and `RemoteExecutionEnv` as
 * `firecrackerVm()`, but the daemon runs on this machine, with no isolation. Files under `root` survive `stop()`, as a
 * VM's disk does. `suspend()` only records that the machine was saved, so tests can follow the lifecycle without KVM.
 */
export function testVm(options: TestVmOptions): TestVm {
	const workspace = resolve(options.root);
	let starts = 0;
	let stops = 0;
	let suspends = 0;
	let restores = 0;
	let saved = false;
	let failRestore = false;
	let failSuspend = false;
	const vm: TestVm = {
		name: options.name ?? "test-vm",
		workspace,
		get starts() {
			return starts;
		},
		get stops() {
			return stops;
		},
		get suspends() {
			return suspends;
		},
		get restores() {
			return restores;
		},
		get saved() {
			return saved;
		},
		failNextRestore() {
			failRestore = true;
		},
		failNextSuspend() {
			failSuspend = true;
		},
		// No real accounts: each gets a directory of its own, as a home would be.
		accountCommand(command: readonly string[]) {
			return command;
		},
		accountWorkspace(account: string) {
			return `${workspace}/home/${account}/conversations`;
		},
		shellCommand(_command: readonly string[], script: string) {
			return ["sh", "-c", `cd ${JSON.stringify(workspace)} && ${script}`];
		},
		async start() {
			await mkdir(workspace, { recursive: true });
			starts++;
			if (saved && !failRestore) restores++;
			saved = false;
			failRestore = false;
			return [localDaemon()];
		},
		async stop() {
			stops++;
			saved = false;
		},
	};
	if (options.snapshots === false) return vm;
	return Object.assign(vm, {
		async suspend(): Promise<"suspended" | "stopped"> {
			if (failSuspend) {
				failSuspend = false;
				await vm.stop();
				return "stopped";
			}
			suspends++;
			saved = true;
			return "suspended";
		},
	});
}
