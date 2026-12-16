// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EnvTarget } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

export interface LocalComputerOptions {
	/** Directory that holds one working directory per conversation. */
	readonly root: string;
}

/**
 * A development computer: each conversation gets its own directory on this machine, with no isolation. Use it for
 * local work and tests; `firecrackerComputer()` is the one to give an agent you do not fully trust.
 *
 * Returns a factory for pi-durable's `HarnessOptions.env`.
 */
export function localComputer(options: LocalComputerOptions): LocalComputer {
	const root = resolve(options.root);
	const inside = (dir: string) => async (target: EnvTarget) => {
		const cwd = target.cwd ?? join(dir, safeSegment(String(target.conversationId)));
		await mkdir(cwd, { recursive: true });
		return new NodeExecutionEnv({ cwd });
	};
	return Object.assign(inside(root), {
		root,
		forAccount: (account: string) => {
			if (!/^[a-z][a-z0-9_-]{0,31}$/.test(account)) throw new Error(`${account} is not an account name`);
			return inside(join(root, "accounts", account));
		},
	});
}

/** A local computer. */
export interface LocalComputer {
	(target: EnvTarget): Promise<NodeExecutionEnv>;
	/** The directory that holds the working directories, as an absolute path. */
	readonly root: string;
	/**
	 * The same computer for one account: its working directories under `<root>/accounts/<account>`. Directories only,
	 * not an account: tools still run as this process's user, so nothing stops one from reading another's files.
	 */
	forAccount(account: string): (target: EnvTarget) => Promise<NodeExecutionEnv>;
}

function safeSegment(id: string): string {
	return id.replace(/[^A-Za-z0-9._-]/g, "_");
}
