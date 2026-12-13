// Copyright (c) 2026 Graziano Labs Corp. All rights reserved.
//
// Build the library release: what a project that uses gbot needs, without the examples, Ergo or the training code.
//
//   node scripts/release.ts [<out-dir>]        (default: release/)
//
// It writes, for the version in package.json:
//   gbot-sdk-<v>.tgz, gbot-computer-<v>.tgz, gbot-server-<v>.tgz   npm packages, compiled to JavaScript with types
//   gbot-firecracker-<v>.tar.gz                                    infra/firecracker: the microVM host's setup
//   gbot-docs-<v>.tar.gz                                           the programming docs (docs/LIBRARY.md is its README)
//   gbot-skill-<v>.tar.gz                                          build-gbot-agent/, the Claude Code skill for a project
//                                                                  that installed the release (docs/library-skill)
//   ergo-<v>-<platform>.tar.gz                                     Ergo, ready to install, with its own Node
//                                                                  (scripts/ergo-release.ts; --no-ergo leaves it out)
//   SHA256SUMS
// .github/workflows/release.yml runs it and attaches the files to the GitHub release.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildErgo } from "./ergo-release.ts";

const repo = resolve(import.meta.dirname, "..");
export const PACKAGES = ["sdk", "computer", "server"] as const;

/** Sections of a doc between these markers are about the repository (examples, Ergo, its tooling) and left out. */
const REPO_ONLY = /<!-- repo-only -->[\s\S]*?<!-- \/repo-only -->\n?/g;

/** GitHub's anchor for a heading. */
function slug(heading: string): string {
	return heading
		.trim()
		.toLowerCase()
		.replace(/[`*_]/g, "")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[^\p{L}\p{N} -]/gu, "")
		.replace(/ /g, "-");
}

/**
 * A doc as the library release ships it: no repo-only sections, no "Example:" paragraphs, and links into the rest of
 * the repository (examples, agents, skills, tests, source) or to anchors that are gone kept as plain text. `docs`
 * names the other docs in the release, which stay links.
 */
export function libraryDoc(markdown: string, docs: readonly string[]): string {
	let text = markdown.replace(REPO_ONLY, "");
	// Paragraphs that point to examples: "Example: [x](../examples/...) shows ..." up to the blank line.
	text = text.replace(/(^|\n\n)Examples?: [\s\S]*?(?=\n\n|$)/g, "$1").replace(/\n{3,}/g, "\n\n");
	const anchors = new Set<string>();
	let fenced = false;
	for (const line of text.split("\n")) {
		if (line.startsWith("```")) fenced = !fenced;
		if (fenced) continue;
		const heading = line.match(/^#{1,6} (.*)$/);
		if (heading?.[1] !== undefined) anchors.add(slug(heading[1]));
		for (const id of line.matchAll(/<a id="([^"]+)"><\/a>/g)) anchors.add(id[1] as string);
	}
	return text.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (link, label: string, target: string) => {
		if (/^[a-z]+:/i.test(target)) return link; // https:, mailto:
		if (target.startsWith("#")) return anchors.has(target.slice(1)) ? link : label;
		const file = target.split("#")[0] as string;
		return docs.includes(file) ? link : label;
	});
}

/** The files of the manual's starter agent: each `path` line followed by a fenced block. */
export function starterFiles(manual: string): Map<string, string> {
	const start = manual.indexOf("### Starter agent");
	const section = manual.slice(start, manual.indexOf("\n### ", start + 1));
	const files = new Map<string, string>();
	for (const match of section.matchAll(/^`([^`]+)`[,:][^\n]*\n(?:[^\n]+\n)*?\n```\w+\n([\s\S]*?)\n```/gm)) {
		files.set(match[1] as string, `${match[2]}\n`);
	}
	return files;
}

/**
 * Write the library's Claude Code skill to `<dir>/build-gbot-agent`: docs/library-skill's SKILL.md and features.md,
 * the manual and architecture as the docs bundle has them, and the manual's starter agent as its template. Unpacked
 * into a project's `.claude/skills/`, it needs nothing else.
 */
export async function writeLibrarySkill(dir: string): Promise<string> {
	const skill = join(dir, "build-gbot-agent");
	const source = join(repo, "docs", "library-skill");
	await mkdir(join(skill, "references"), { recursive: true });
	await cp(join(source, "SKILL.md"), join(skill, "SKILL.md"));
	await cp(join(source, "features.md"), join(skill, "references", "features.md"));
	const names = ["PROGRAMMERS_MANUAL.md", "ARCHITECTURE.md"];
	for (const name of names) {
		const text = await readFile(join(repo, "docs", name), "utf8");
		await writeFile(join(skill, "references", name), libraryDoc(text, names));
	}
	const manual = await readFile(join(repo, "docs", "PROGRAMMERS_MANUAL.md"), "utf8");
	for (const [path, text] of starterFiles(manual)) {
		await mkdir(join(skill, "template", path, ".."), { recursive: true });
		await writeFile(join(skill, "template", path), text);
	}
	await cp(join(repo, "COPYRIGHT"), join(skill, "COPYRIGHT"));
	return skill;
}

function run(command: string, args: string[], cwd = repo): void {
	execFileSync(command, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });
}

/** Rewrite `from "./x.ts"` to `from "./x.js"` in emitted declarations, which tsc leaves as written. */
async function fixDeclarations(dir: string): Promise<void> {
	for (const entry of await readdir(dir, { recursive: true })) {
		if (!entry.endsWith(".d.ts")) continue;
		const path = join(dir, entry);
		const text = await readFile(path, "utf8");
		await writeFile(path, text.replace(/((?:from|import)\s*\(?\s*["']\.{1,2}\/[^"']*)\.ts(["'])/g, "$1.js$2"));
	}
}

async function tarball(stage: string, name: string, out: string): Promise<void> {
	run("tar", ["-czf", join(out, `${name}.tar.gz`), name], stage);
}

async function main(): Promise<void> {
	const { version } = JSON.parse(await readFile(join(repo, "package.json"), "utf8")) as { version: string };
	const args = process.argv.slice(2);
	const ergo = !args.includes("--no-ergo");
	const out = resolve(args.filter((arg) => arg !== "--no-ergo")[0] ?? join(repo, "release"));
	await rm(out, { recursive: true, force: true });
	await mkdir(out, { recursive: true });
	const copyright = join(repo, "COPYRIGHT");
	const tsc = join(repo, "node_modules", ".bin", "tsc");

	// The packages: compiled, because Node does not strip types from files under node_modules.
	for (const name of PACKAGES) {
		const dir = join(repo, "packages", name);
		await rm(join(dir, "dist"), { recursive: true, force: true });
		run(tsc, ["-p", join(dir, "tsconfig.build.json")]);
		await fixDeclarations(join(dir, "dist"));
		await cp(copyright, join(dir, "COPYRIGHT"));
		try {
			run("pnpm", ["pack", "--pack-destination", out], dir);
		} finally {
			await rm(join(dir, "COPYRIGHT"), { force: true });
		}
	}

	const stage = await mkdtemp(join(tmpdir(), "gbot-release-"));
	try {
		// The microVM host's setup scripts and the desktop image's files.
		const firecracker = join(stage, `gbot-firecracker-${version}`);
		await cp(join(repo, "infra", "firecracker"), firecracker, { recursive: true });
		await cp(copyright, join(firecracker, "COPYRIGHT"));
		await tarball(stage, `gbot-firecracker-${version}`, out);

		// The programming docs.
		const docs = join(stage, `gbot-docs-${version}`);
		await mkdir(docs);
		const files: Record<string, string> = {
			"README.md": "docs/LIBRARY.md",
			"PROGRAMMERS_MANUAL.md": "docs/PROGRAMMERS_MANUAL.md",
			"ARCHITECTURE.md": "docs/ARCHITECTURE.md",
			"CHANGELOG.md": "CHANGELOG.md",
		};
		const names = [...Object.keys(files), "../CHANGELOG.md"];
		for (const [name, source] of Object.entries(files)) {
			const text = await readFile(join(repo, source), "utf8");
			const doc = libraryDoc(text, names).replaceAll("](../CHANGELOG.md", "](CHANGELOG.md");
			await writeFile(join(docs, name), doc);
		}
		await cp(copyright, join(docs, "COPYRIGHT"));
		await tarball(stage, `gbot-docs-${version}`, out);

		// The Claude Code skill. Its folder has no version in its name: it unpacks straight into .claude/skills/.
		const skills = join(stage, "skill");
		await writeLibrarySkill(skills);
		run("tar", ["-czf", join(out, `gbot-skill-${version}.tar.gz`), "build-gbot-agent"], skills);
	} finally {
		await rm(stage, { recursive: true, force: true });
	}

	if (ergo) await buildErgo(out);

	const sums: string[] = [];
	for (const file of (await readdir(out)).sort()) {
		sums.push(
			`${createHash("sha256")
				.update(await readFile(join(out, file)))
				.digest("hex")}  ${file}`,
		);
	}
	await writeFile(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
	console.log(`gbot ${version} release in ${relative(process.cwd(), out) || "."}:`);
	for (const line of sums) console.log(`  ${line.split("  ")[1]}`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
