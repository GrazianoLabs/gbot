// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Clean computers for eval suites: a machine is prepared once per run, and each sample gets a copy of it, so no
// sample sees another's files. See "Clean computers" in docs/PROGRAMMERS_MANUAL.md.
import { execFile } from "node:child_process";
import { cp, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EnvTarget } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
	type FirecrackerVmOptions,
	firecrackerComputer,
	firecrackerHome,
	type MicrovmComputer,
	microvmComputer,
	tapPool,
	testVm,
} from "@gbot/computer";

const run = promisify(execFile);

/**
 * What a machine's `setup` gets: a shell on the machine in the directory that holds the conversations' working
 * directories, so a sample finds what setup put there at `..` from its own.
 */
export interface MachineSetupContext {
	readonly env: ExecutionEnv;
	exec(command: string): Promise<{ readonly code: number; readonly output: string }>;
}

/**
 * Where a suite's samples run: `prepare()` builds the base machine once per run, and `copy()` gives each sample a
 * machine of its own made from it.
 */
export interface EvalMachine {
	readonly name: string;
	/** The most samples that can run at once, such as the free tap devices. Default: no limit. */
	slots?(): Promise<number>;
	/** Build the base machine in `dir` and shut it down. */
	prepare(dir: string): Promise<void>;
	/** A machine for one sample, its state in `dir`, made from the base. The runner stops it after the sample. */
	copy(dir: string): Promise<MicrovmComputer>;
}

export interface EvalMachineOptions {
	/** Runs once on the base machine before any sample, for example to install packages or clone a repository. */
	readonly setup?: (machine: MachineSetupContext) => Promise<void>;
	readonly onLog?: (text: string) => void;
}

/** Run a command in an environment and collect its output. */
export async function execIn(env: ExecutionEnv, command: string): Promise<{ code: number; output: string }> {
	let output = "";
	const result = await env.exec(command, { onOutput: (text) => (output += text) }, BACKGROUND_CONTEXT);
	if (!result.ok) throw result.error;
	return { code: result.value.exitCode, output: output.trim() };
}

async function runSetup(computer: MicrovmComputer, cwd: string, setup: EvalMachineOptions["setup"]): Promise<void> {
	if (setup === undefined) return;
	const env = await computer({ conversationId: "eval-setup", cwd } as unknown as EnvTarget);
	await setup({ env, exec: (command) => execIn(env, command) });
}

/**
 * Firecracker microVMs for evals. Each sample boots its own VM from a copy of the base disk (`cp --reflink=auto`, so
 * a copy-on-write file system copies nothing) and is stopped and deleted after the sample; without `setup` the copy
 * is of the image itself. Samples run at most as many at once as there are tap devices. Needs a host prepared by
 * `infra/firecracker/setup.sh`, as `firecrackerComputer()` does.
 */
export function firecrackerMachine(
	options: Omit<FirecrackerVmOptions, "stateDir"> & EvalMachineOptions = {},
): EvalMachine {
	const { setup, ...vm } = options;
	let base: string | undefined;
	return {
		name: `firecracker:${vm.image ?? "rootfs"}`,
		async slots() {
			return Math.max(1, (await tapPool(vm.home ?? firecrackerHome())).length);
		},
		async prepare(dir) {
			if (setup === undefined) return;
			const stateDir = join(dir, "vm");
			const disk = join(dir, "disk");
			const computer = firecrackerComputer({ ...vm, stateDir, idle: "stop", idleTimeoutMs: 0 });
			try {
				await runSetup(computer, computer.vm.workspace, setup);
			} finally {
				// Shutting down flushes the guest's writes to the disk.
				await computer.stop();
			}
			// Keep only the disk, and delete the base machine's state directory: that frees its tap device for the
			// samples, so a host with a single tap still runs them, one at a time.
			await mkdir(disk, { recursive: true });
			for (const file of ["disk.ext4", "disk.image"]) {
				if (await exists(join(stateDir, file))) await rename(join(stateDir, file), join(disk, file));
			}
			await rm(stateDir, { recursive: true, force: true });
			base = disk;
		},
		async copy(dir) {
			await mkdir(dir, { recursive: true });
			if (base !== undefined) {
				for (const file of ["disk.ext4", "disk.image"]) {
					const from = join(base, file);
					if (await exists(from)) await run("cp", ["--reflink=auto", "--sparse=always", from, join(dir, file)]);
				}
			}
			return firecrackerComputer({ ...vm, stateDir: dir, idle: "stop", idleTimeoutMs: 0 });
		},
	};
}

/**
 * The same on `testVm()`, which runs pi-env's daemon on this machine with no isolation, for tests and CI: the base
 * is a directory, and each sample gets a copy of it.
 */
export function testMachine(options: EvalMachineOptions = {}): EvalMachine {
	let base: string | undefined;
	return {
		name: "test-vm",
		async prepare(dir) {
			const root = join(dir, "root");
			await mkdir(root, { recursive: true });
			const computer = microvmComputer(testVm({ root }), { idleTimeoutMs: 0, onLog: options.onLog });
			try {
				await runSetup(computer, root, options.setup);
			} finally {
				await computer.stop();
			}
			base = root;
		},
		async copy(dir) {
			const root = join(dir, "root");
			if (base === undefined) await mkdir(root, { recursive: true });
			else await cp(base, root, { recursive: true });
			return microvmComputer(testVm({ root }), { idleTimeoutMs: 0, onLog: options.onLog });
		},
	};
}

async function exists(path: string): Promise<boolean> {
	return stat(path).then(
		() => true,
		() => false,
	);
}
