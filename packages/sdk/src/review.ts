// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { ToolRegistration } from "@earendil-works/pi-durable";

/**
 * Where a tool carries its mark. pi-durable hands extensions and wraps copies of a registration (`{ ...tool, execute }`),
 * so the mark rides along as an own symbol property, which a spread copies.
 */
const REVIEW = Symbol.for("gbot.review");

/**
 * Mark a tool for the reviewer, as `bash` is: on a gbot server each call is checked by its auto-review before it runs,
 * and is allowed, denied, or sent to the owner for approval. Use it for tools that act outside the agent's own files,
 * such as one that writes anywhere on disk or posts to a website. Without a server the tool runs as written.
 */
export function requireReview<T extends ToolRegistration>(tool: T): T {
	const copy = { ...tool };
	Object.defineProperty(copy, REVIEW, { value: true, enumerable: true });
	return copy;
}

/** Whether `tool` was made with `requireReview()`. */
export function reviewOf(tool: ToolRegistration): boolean {
	return (tool as { [REVIEW]?: boolean })[REVIEW] === true;
}
