// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The config for running this agent for real: `pnpm --filter @gbot/example-skills-agent serve`.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	// One directory of skills per domain. Each holds skill folders (<name>/SKILL.md and its files) or <name>.md files.
	memory: { skills: ["skills/finance", "skills/travel", "skills/writing"] },
	// The invoice checker is the operator's own script, so it runs without the reviewer.
	review: { allow: [/^node skills\/invoice-review\/scripts\/check-totals\.mjs [\w.-]+$/] },
});
