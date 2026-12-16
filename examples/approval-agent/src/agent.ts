// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An agent with a tool the owner must approve: publish_post asks the owner first, every time.
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent, requireApproval } from "@gbot/sdk";
import { Type } from "typebox";

/** The posts published so far: the stand-in for a real blog. */
export const published: { title: string; body: string }[] = [];

const publishPost = requireApproval(
	defineTool({
		name: "publish_post",
		description: "Publish a post on the owner's public blog.",
		parameters: Type.Object({ title: Type.String(), body: Type.String() }),
		execute: async ({ title, body }) => {
			published.push({ title, body });
			return { output: [{ type: "text", text: `Published "${title}".` }] };
		},
	}),
	// The owner has an hour to answer; then the call is denied. Without this, the config's or 24 hours.
	{ timeoutMs: 3_600_000 },
);

export default defineAgent({
	name: "blog-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You help the owner run their blog. When they ask for a post, write it and publish it with publish_post; the " +
		"owner approves each post before it goes out. If a post is not approved, say so in one sentence.",
	tools: [publishPost],
});
