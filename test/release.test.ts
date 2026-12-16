// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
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
import { libraryDoc, PACKAGES, starterFiles, writeLibrarySkill } from "../scripts/release.ts";

const run = promisify(execFile);
const repo = join(import.meta.dirname, "..");
const COPYRIGHT = "Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0";
const DOCS = ["README.md", "PROGRAMMERS_MANUAL.md", "ARCHITECTURE.md", "CHANGELOG.md", "../CHANGELOG.md"];

/**
 * Source files: code in a language with comments, the extensionless scripts of the desktop image, and the hand-written
 * config files that take comments (CI workflows, systemd units, the workspace, Firecracker versions, the Worker).
 * Not the lockfile, .nvmrc, the .env.example that setup copies into the owner's settings, or third-party files, which
 * keep their own copyright: the only one is Unsloth's Qwen3.5 chat template (training/python/chat_template.qwen3.5.jinja).
 */
function isSource(path: string): boolean {
	return (
		/\.(ts|js|mjs|py|sh|html|yml|service|socket|desktop|jsonc)$/.test(path) ||
		/(^|\/)\.gitignore$/.test(path) ||
		["pnpm-workspace.yaml", "infra/firecracker/versions.env"].includes(path) ||
		/^infra\/firecracker\/(gbot-jail|desktop\/files\/usr\/local\/(bin|lib)\/.+)$/.test(path)
	);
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

	it("the library skill holds its references and the starter agent, and points nowhere outside itself", async () => {
		const work = await mkdtemp(join(tmpdir(), "gbot-skill-test-"));
		try {
			const skill = await writeLibrarySkill(work);
			const files = (await readdir(skill, { recursive: true })).filter((f) => f.includes(".")).sort();
			expect(files).toEqual([
				"SKILL.md",
				"references/ARCHITECTURE.md",
				"references/PROGRAMMERS_MANUAL.md",
				"references/features.md",
				"template/gbot.config.ts",
				"template/package.json",
				"template/src/agent.ts",
				"template/src/main.ts",
				"template/src/suite.ts",
			]);
			const text = await readFile(join(skill, "SKILL.md"), "utf8");
			expect(text).toMatch(/^---\nname: build-gbot-agent\ndescription: [^\n]{1,1024}\n---\n/);
			expect(text).toContain(COPYRIGHT);
			for (const name of ["SKILL.md", "references/features.md", "references/PROGRAMMERS_MANUAL.md"]) {
				const doc = await readFile(join(skill, name), "utf8");
				expect(doc, name).not.toMatch(
					/\bErgo\b|agents\/ergo|examples\/|@gbot\/example-|pnpm check|training\/round\.sh/,
				);
				for (const [, target] of doc.matchAll(/\]\(([^)\s]+)\)/g)) {
					const file = (target as string).split("#")[0] as string;
					if (/^[a-z]+:/i.test(file) || file === "") continue;
					expect(
						files.some(
							(f) => join(name, "..", file).replace(/\/$/, "") === f || f.startsWith(join(name, "..", file)),
						),
						`${name} -> ${target}`,
					).toBe(true);
				}
			}
			// The manual's section names the skill and features.md use must be in the manual it ships.
			const manual = await readFile(join(skill, "references", "PROGRAMMERS_MANUAL.md"), "utf8");
			const headings = new Set([...manual.matchAll(/^#{2,4} (.+)$/gm)].map((m) => m[1] as string));
			const features = await readFile(join(skill, "references", "features.md"), "utf8");
			const missing: string[] = [];
			/** "A, B" names sections A and B, but a heading may hold a comma itself: take the longest that is one. */
			const check = (cell: string) => {
				const parts = cell
					.replace(/\s+/g, " ")
					.replace(/ \([^)]*\)/g, "")
					.split(", ");
				while (parts.length > 0) {
					let n = parts.length;
					while (n > 1 && !headings.has(parts.slice(0, n).join(", "))) n--;
					const name = parts.splice(0, n).join(", ");
					if (!headings.has(name)) missing.push(name);
				}
			};
			for (const row of features.matchAll(/^\| [^|]+ \| ([^|`-][^|]*) \|/gm)) {
				if (row[1] !== "Manual section") check(row[1] as string);
			}
			for (const quoted of text.matchAll(/"((?:\d+\. )?[A-Z][a-z][^"]*)"/g)) check(quoted[1] as string);
			expect(missing).toEqual([]);
		} finally {
			await rm(work, { recursive: true, force: true });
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
					`gbot-skill-${v}.tar.gz`,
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
