// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The build-gbot-agent skill's template must run as the skill says: copied to examples/<name>, it answers offline and
// its eval suite passes on its scripted model. The copy borrows approval-agent's node_modules, which has the same
// dependencies, so the test needs no `pnpm install`.
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const repo = join(import.meta.dirname, "..");
const template = join(repo, "skills", "build-gbot-agent", "template");

describe("build-gbot-agent skill", () => {
	it("has the same dependencies as approval-agent, whose node_modules the test borrows", async () => {
		const deps = async (path: string) =>
			(JSON.parse(await readFile(join(path, "package.json"), "utf8")) as { dependencies: object }).dependencies;
		expect(await deps(template)).toEqual(await deps(join(repo, "examples", "approval-agent")));
	});

	it("template answers offline and passes its eval suite", async () => {
		const dir = await mkdtemp(join(repo, "examples", ".skill-template-"));
		try {
			await cp(template, dir, { recursive: true });
			await symlink(join(repo, "examples", "approval-agent", "node_modules"), join(dir, "node_modules"));
			const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: "1" };
			delete env.ANTHROPIC_API_KEY;
			const main = await run(process.execPath, ["src/main.ts"], { cwd: dir, env, timeout: 90_000 });
			expect(main.stdout).toContain("agent: Order A100: shipped on 2026-11-28.");
			expect(main.stdout).toContain("agent: Order A101: waiting for payment.");
			const cli = join(repo, "packages", "server", "src", "cli.ts");
			const out = join(dir, ".eval");
			const evaluated = await run(process.execPath, [cli, "eval", "run", "src/suite.ts", "--faux", "--out", out], {
				cwd: dir,
				env,
				timeout: 90_000,
			});
			expect(evaluated.stdout).toContain("| Pass rate | 100% |");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
