// Copyright (c) 2026 Graziano Labs Corp. All rights reserved.
//
// The library release: every source file carries the copyright line, the manual's starter agent is the skill's tested
// template, and the docs bundle has nothing that points into the rest of the repository. With GBOT_RELEASE_TEST=1 it
// also builds the release, installs the packages in a project outside the repository with npm (network) and runs the
// starter agent offline.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { libraryDoc, PACKAGES } from "../scripts/release.ts";

const run = promisify(execFile);
const repo = join(import.meta.dirname, "..");
const COPYRIGHT = "Copyright (c) 2026 Graziano Labs Corp. All rights reserved.";
const DOCS = ["README.md", "PROGRAMMERS_MANUAL.md", "ARCHITECTURE.md", "CHANGELOG.md", "../CHANGELOG.md"];

/** Source files: code in a language with comments, and the extensionless scripts of the desktop image. */
function isSource(path: string): boolean {
	return (
		/\.(ts|js|mjs|py|sh|html)$/.test(path) ||
		/^infra\/firecracker\/(gbot-jail|desktop\/files\/usr\/local\/(bin|lib)\/.+)$/.test(path)
	);
}

/** The files of the manual's starter agent: each `path` line followed by a fenced block. */
function starterFiles(manual: string): Map<string, string> {
	const start = manual.indexOf("### Starter agent");
	const section = manual.slice(start, manual.indexOf("\n### ", start + 1));
	const files = new Map<string, string>();
	for (const match of section.matchAll(/^`([^`]+)`[,:][^\n]*\n(?:[^\n]+\n)*?\n```\w+\n([\s\S]*?)\n```/gm)) {
		files.set(match[1] as string, `${match[2]}\n`);
	}
	return files;
}

async function version(): Promise<string> {
	return (JSON.parse(await readFile(join(repo, "package.json"), "utf8")) as { version: string }).version;
}

describe("library release", () => {
	it("every source file starts with the copyright line", async () => {
		const { stdout } = await run("git", ["ls-files"], { cwd: repo });
		const missing: string[] = [];
		for (const path of stdout.trim().split("\n").filter(isSource)) {
			const head = (await readFile(join(repo, path), "utf8")).split("\n").slice(0, 3).join("\n");
			if (!head.includes(COPYRIGHT)) missing.push(path);
		}
		expect(missing, `add "${COPYRIGHT}" as a comment at the top`).toEqual([]);
	});

	it("the manual's starter agent is the build-gbot-agent template, on this version's packages", async () => {
		const manual = await readFile(join(repo, "docs", "PROGRAMMERS_MANUAL.md"), "utf8");
		const files = starterFiles(manual);
		expect([...files.keys()].sort()).toEqual([
			"gbot.config.ts",
			"package.json",
			"src/agent.ts",
			"src/main.ts",
			"src/suite.ts",
		]);
		const template = join(repo, "skills", "build-gbot-agent", "template");
		for (const [path, text] of files) {
			if (path === "package.json") continue;
			const source = (await readFile(join(template, path), "utf8")).replace(`// ${COPYRIGHT}\n//\n`, "");
			expect(text, path).toBe(source);
		}
		const pkg = JSON.parse(files.get("package.json") as string) as { dependencies: Record<string, string> };
		const v = await version();
		for (const name of PACKAGES) {
			expect(pkg.dependencies[`@gbot/${name}`]).toBe(`file:vendor/gbot-${name}-${v}.tgz`);
		}
		const templateDeps = (JSON.parse(await readFile(join(template, "package.json"), "utf8")) as typeof pkg)
			.dependencies;
		for (const [name, spec] of Object.entries(templateDeps)) {
			if (!name.startsWith("@gbot/")) expect(pkg.dependencies[name], name).toBe(spec);
		}
		expect(manual).toContain(`gbot-sdk-${v}.tgz`);
		expect(await readFile(join(repo, "docs", "LIBRARY.md"), "utf8")).toMatch(new RegExp(`^# gbot ${v}\\n`));
	});

	it("the docs bundle points nowhere outside itself", async () => {
		for (const name of ["PROGRAMMERS_MANUAL.md", "ARCHITECTURE.md", "LIBRARY.md"]) {
			const doc = libraryDoc(await readFile(join(repo, "docs", name), "utf8"), DOCS);
			expect(doc, name).not.toContain("repo-only");
			expect(doc, name).not.toMatch(/\]\(\.\.\/(?!CHANGELOG\.md)/);
			expect(doc, name).not.toMatch(
				/\]\((?!https?:|mailto:|#|README\.md|PROGRAMMERS_MANUAL\.md|ARCHITECTURE\.md|CHANGELOG\.md|\.\.\/CHANGELOG\.md)/,
			);
			expect(doc, name).not.toMatch(/\bErgo\b|agents\/ergo|@gbot\/example-|training\/round\.sh/);
		}
	});

	it.runIf(process.env.GBOT_RELEASE_TEST === "1")(
		"installs from the tarballs outside the repository and runs the starter agent",
		async () => {
			const v = await version();
			const work = await mkdtemp(join(tmpdir(), "gbot-release-test-"));
			try {
				const out = join(work, "release");
				await run(process.execPath, [join(repo, "scripts", "release.ts"), out], { cwd: repo, timeout: 300_000 });
				const names = (await readdir(out)).sort();
				expect(names).toEqual([
					"SHA256SUMS",
					`gbot-computer-${v}.tgz`,
					`gbot-docs-${v}.tar.gz`,
					`gbot-firecracker-${v}.tar.gz`,
					`gbot-sdk-${v}.tgz`,
					`gbot-server-${v}.tgz`,
				]);
				const project = join(work, "my-agent");
				await mkdir(join(project, "vendor"), { recursive: true });
				for (const name of PACKAGES) {
					await run("cp", [join(out, `gbot-${name}-${v}.tgz`), join(project, "vendor")]);
				}
				const manual = await readFile(join(repo, "docs", "PROGRAMMERS_MANUAL.md"), "utf8");
				for (const [path, text] of starterFiles(manual)) {
					await mkdir(join(project, path, ".."), { recursive: true });
					await writeFile(join(project, path), text);
				}
				await run("npm", ["install", "--no-audit", "--no-fund"], { cwd: project, timeout: 300_000 });
				const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: "1" };
				delete env.ANTHROPIC_API_KEY;
				const gbot = join(project, "node_modules", ".bin", "gbot");
				expect((await run(gbot, ["--version"], { cwd: project, env })).stdout).toContain(`gbot ${v}`);
				const main = await run(process.execPath, ["src/main.ts"], { cwd: project, env, timeout: 90_000 });
				expect(main.stdout).toContain("agent: Order A100: shipped on 2026-11-28.");
				const evaluated = await run(gbot, ["eval", "run", "src/suite.ts", "--faux"], {
					cwd: project,
					env,
					timeout: 90_000,
				});
				expect(evaluated.stdout).toContain("| Pass rate | 100% |");
			} finally {
				await rm(work, { recursive: true, force: true });
			}
		},
		600_000,
	);
});
