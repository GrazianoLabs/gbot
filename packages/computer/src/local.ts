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
 * local work and tests; the Docker computer (milestone 3) is the one to give an agent you do not fully trust.
 *
 * Returns a factory for pi-durable's `HarnessOptions.env`.
 */
export function localComputer(options: LocalComputerOptions): (target: EnvTarget) => Promise<NodeExecutionEnv> {
	const root = resolve(options.root);
	return async (target) => {
		const cwd = target.cwd ?? join(root, safeSegment(String(target.conversationId)));
		await mkdir(cwd, { recursive: true });
		return new NodeExecutionEnv({ cwd });
	};
}

function safeSegment(id: string): string {
	return id.replace(/[^A-Za-z0-9._-]/g, "_");
}
