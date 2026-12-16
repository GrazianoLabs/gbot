// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { ToolRegistration } from "@earendil-works/pi-durable";

/** How a tool that needs the owner's approval waits for it. */
export interface ApprovalSettings {
	/** How long the owner has to answer, in ms; then the call is denied. Default: the server's, 24 hours. */
	readonly timeoutMs?: number;
	/**
	 * Ask before every call, even after the owner chose "always allow" for this tool: for calls that destroy or spend
	 * something. Default `false`.
	 */
	readonly alwaysAsk?: boolean;
}

interface Gate {
	readonly settings: ApprovalSettings;
	/** The tool as written, which runs once the owner approves. */
	readonly tool: ToolRegistration;
}

/**
 * Where a gated tool keeps its gate. pi-durable hands a wrap a copy of the registration (`{ ...tool, execute }`), so the
 * gate rides along as an own symbol property, which a spread copies.
 */
const GATE = Symbol.for("gbot.approval");

/**
 * Mark a tool as needing the owner's approval for every call. A gbot server asks the owner on their channels (Telegram
 * buttons, an email reply, or the API), and the call runs only once they approve. Without a server to ask, the call is
 * refused: the returned tool never runs the original by itself.
 */
export function requireApproval<T extends ToolRegistration>(tool: T, settings: ApprovalSettings = {}): T {
	const timeoutMs = settings.timeoutMs;
	if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
		throw new TypeError(`requireApproval(${tool.name}): timeoutMs must be a positive number of milliseconds`);
	}
	const refusing = {
		...tool,
		execute: async () => ({
			output: [
				{
					type: "text" as const,
					text: `${tool.name} needs the owner's approval, and nothing here can ask them, so it was not run.`,
				},
			],
			isError: true,
		}),
	} as T;
	Object.defineProperty(refusing, GATE, {
		value: Object.freeze({ settings: Object.freeze({ ...settings }), tool }),
		enumerable: true,
	});
	return refusing;
}

/** The approval settings and the original tool of a tool made with `requireApproval()`, else `undefined`. */
export function approvalOf(tool: ToolRegistration): Gate | undefined {
	return (tool as { [GATE]?: Gate })[GATE];
}
