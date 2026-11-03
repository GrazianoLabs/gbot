import type { ToolRegistration } from "@earendil-works/pi-durable";

const marked = new WeakSet<ToolRegistration>();

/**
 * Mark a tool for the reviewer, as `bash` is: on a gbot server each call is checked by its auto-review before it runs,
 * and is allowed, denied, or sent to the owner for approval. Use it for tools that act outside the agent's own files,
 * such as one that writes anywhere on disk or posts to a website. Without a server the tool runs as written.
 */
export function requireReview<T extends ToolRegistration>(tool: T): T {
	const copy = { ...tool };
	marked.add(copy);
	return copy;
}

/** Whether `tool` was made with `requireReview()`. */
export function reviewOf(tool: ToolRegistration): boolean {
	return marked.has(tool);
}
