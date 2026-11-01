import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { localDaemon } from "@earendil-works/pi-env";
import type { MicroVm } from "./microvm.ts";

export interface TestVmOptions {
	/** Directory on this machine that plays the machine's disk: conversations get working directories under it. */
	readonly root: string;
	readonly name?: string;
}

/** A `MicroVm` stand-in that counts its boots and shutdowns. */
export interface TestVm extends MicroVm {
	readonly starts: number;
	readonly stops: number;
}

/**
 * Stands in for a microVM where there is no KVM, such as CI: the same pi-env daemon and `RemoteExecutionEnv` as
 * `firecrackerVm()`, but the daemon runs on this machine, with no isolation. Files under `root` survive `stop()`, as a
 * VM's disk does.
 */
export function testVm(options: TestVmOptions): TestVm {
	const workspace = resolve(options.root);
	let starts = 0;
	let stops = 0;
	return {
		name: options.name ?? "test-vm",
		workspace,
		get starts() {
			return starts;
		},
		get stops() {
			return stops;
		},
		async start() {
			await mkdir(workspace, { recursive: true });
			starts++;
			return [localDaemon()];
		},
		async stop() {
			stops++;
		},
	};
}
