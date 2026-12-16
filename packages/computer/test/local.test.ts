// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localComputer } from "../src/index.ts";

describe("localComputer", () => {
	let root: string;
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "gbot-computer-"));
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("gives each conversation its own working directory", async () => {
		const env = localComputer({ root });
		const a = await env({ conversationId: "conv-a" } as never);
		const b = await env({ conversationId: "conv-b" } as never);
		expect(a.cwd).toBe(join(root, "conv-a"));
		expect(b.cwd).toBe(join(root, "conv-b"));
		expect((await stat(a.cwd)).isDirectory()).toBe(true);
	});
});
