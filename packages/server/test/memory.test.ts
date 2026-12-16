// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type JsonObject, MemoryStorage, type Storage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	dateIn,
	type Gbot,
	type GbotConfig,
	parseSkill,
	renderMemory,
	resolveConfig,
	startGbot,
} from "../src/index.ts";

const agent = defineAgent({ name: "rememberer", model: { provider: "faux", modelId: "faux-1" } });
const API_TOKEN = "api-token-0123456789";

type Context = { systemPrompt?: string; messages: readonly { role: string; sections?: unknown }[] };

/** What the model was told: the system prompt, and the section changes pi-durable sends as system messages. */
function promptOf(context: Context): string {
	const changes = context.messages.flatMap((message) =>
		Object.values((message.sections ?? {}) as Record<string, string>),
	);
	return [context.systemPrompt ?? "", ...changes].join("\n");
}

type Step = { tool: string; args: JsonObject } | "answer";

/**
 * A model that makes the given tool calls in order, one per response, and answers each input with the last tool
 * result. It records every system prompt it was given.
 */
function scripted(steps: Step[][]) {
	const prompts: string[] = [];
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const responses = steps.flatMap((turn) => [
		...turn.map((step) => (context: Context) => {
			prompts.push(promptOf(context));
			if (step === "answer") return fauxAssistantMessage("ok");
			return fauxAssistantMessage(fauxToolCall(step.tool, step.args), { stopReason: "toolUse" });
		}),
		(context: Context) => {
			prompts.push(promptOf(context));
			const last = context.messages.findLast((message) => message.role !== "system") as { content?: unknown };
			const text = Array.isArray(last.content)
				? last.content.map((block: { text?: string }) => block.text ?? "").join("")
				: String(last.content);
			return fauxAssistantMessage(text);
		},
	]);
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, prompts };
}

describe("memory", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-memory-"));
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	async function start(
		models: ReturnType<typeof createModels>,
		extra: Partial<GbotConfig> = {},
		storage: Storage | null = new MemoryStorage(),
	) {
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: "127.0.0.1:0", token: API_TOKEN },
					router: { batchMs: 0 },
					...extra,
				},
				dir,
				join(dir, "gbot.config.ts"),
			),
			{ models, ...(storage === null ? {} : { storage }) },
		);
		return gbot;
	}

	const ask = async (text: string) => {
		const id = gbot!.router.accept({ channel: "http", text });
		return ((await gbot!.router.wait(id)) as { text: string }).text;
	};
	const api = (path: string, init: RequestInit = {}) =>
		fetch(`${gbot!.api.url}${path}`, {
			...init,
			headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
		});

	it("keeps the profile, today's log and the scratchpad in every prompt", async () => {
		const { models, prompts } = scripted([
			[
				{ tool: "memory_profile", args: { text: "The owner is Marco. He prefers short answers." } },
				{ tool: "memory_log", args: { text: "Booked the dentist for Friday." } },
				{ tool: "scratchpad_set", args: { key: "trip", text: "Waiting for the hotel to confirm.", days: 2 } },
			],
			[],
		]);
		await start(models);
		expect(await ask("Remember this")).toMatch(/^Kept trip until \d{4}-\d{2}-\d{2}\.$/);
		await ask("What do you know?");
		const last = prompts.at(-1) as string;
		expect(last).toContain("Core profile:\nThe owner is Marco. He prefers short answers.");
		expect(last).toMatch(/Recent logs[^\n]*\n\d{4}-\d{2}-\d{2}:\n- \d\d:\d\d Booked the dentist for Friday\./);
		expect(last).toMatch(/Scratchpad:\n- trip \(until \d{4}-\d{2}-\d{2}\): Waiting for the hotel to confirm\./);
		// The very first prompt had an empty profile.
		expect(prompts[0]).toContain("Core profile: (empty)");
		const memory = (await (await api("/v1/memory")).json()) as { profile: string; scratchpad: object };
		expect(memory.profile).toBe("The owner is Marco. He prefers short answers.");
		expect(Object.keys(memory.scratchpad)).toEqual(["trip"]);
	});

	it("saves notes, finds them by full-text search after a restart, and lets the owner edit the profile", async () => {
		const first = scripted([
			[
				{
					tool: "note_save",
					args: { title: "Wifi at the cabin", text: "The network is Pinecone, password on the fridge." },
				},
			],
			[{ tool: "memory_log", args: { text: "Fixed the router at the cabin." } }],
		]);
		await start(first.models, {}, null);
		const saved = await ask("Note the wifi");
		const id = /Saved note (n[0-9a-f]{8})\./.exec(saved)?.[1];
		expect(id).toBeDefined();
		await ask("Log it");
		await gbot!.close();
		gbot = undefined;

		const second = scripted([
			[{ tool: "memory_search", args: { query: "cabin" } }],
			[{ tool: "note_read", args: { id: id as string } }],
			[{ tool: "memory_search", args: { query: 'unbalanced "quote' } }],
		]);
		await start(second.models, {}, null);
		const found = await ask("Where is the wifi password?");
		expect(found).toContain(`note ${id}: Wifi at the cabin`);
		expect(found).toContain("Log of ");
		expect(await ask("Read it")).toBe("# Wifi at the cabin\n\nThe network is Pinecone, password on the fridge.");
		expect(await ask("Search badly")).toBe("Nothing found.");

		const hits = (await (await api("/v1/memory/search?q=pinecone")).json()) as { hits: { id: string }[] };
		expect(hits.hits.map((hit) => hit.id)).toEqual([id]);
		expect((await api(`/v1/memory/notes/${id}`)).status).toBe(200);
		expect((await api("/v1/memory/notes/nope")).status).toBe(404);
		const put = await api("/v1/memory/profile", { method: "PUT", body: JSON.stringify({ text: "Owner: Marco." }) });
		expect(put.status).toBe(200);
		expect((await gbot!.memory!.core()).profile).toBe("Owner: Marco.");
	});

	it("lists skills from the skills directory, loads them, and saves new ones only with approval", async () => {
		await mkdir(join(dir, "skills"));
		await writeFile(
			join(dir, "skills", "weekly-report.md"),
			"---\ndescription: Write the owner's weekly report.\n---\n\n# Weekly report\n\nList what got done.\n",
		);
		const { models, prompts } = scripted([
			[{ tool: "skill_load", args: { name: "weekly-report" } }],
			[
				{
					tool: "skill_save",
					args: {
						name: "trip-planning",
						description: "Plan a trip.",
						body: "Check flights first.",
						approval_reason: "We plan trips often.",
					},
				},
			],
			[{ tool: "skill_delete", args: { name: "weekly-report" } }],
			[{ tool: "skill_delete", args: { name: "trip-planning", approval_reason: "A better one replaced it." } }],
		]);
		await start(models, { memory: { skills: "skills" } });
		expect(prompts.length).toBe(0);
		expect(await ask("Write the report")).toBe("# Weekly report\n\nList what got done.");
		expect(prompts[0]).toContain("- weekly-report: Write the owner's weekly report.");

		const answer = (async () => ask("Remember how to plan trips"))();
		let code: string | undefined;
		const deadline = Date.now() + 5000;
		while (code === undefined && Date.now() < deadline) {
			code = (await gbot!.approvals.list()).find((request) => request.status === "pending")?.code;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect((await gbot!.approvals.get(code as string))?.tool).toBe("skill_save");
		await gbot!.approvals.decide(code as string, "approve", "api");
		expect(await answer).toBe("Saved skill trip-planning.");
		const file = await readFile(join(dir, "skills", "rememberer", "trip-planning.md"), "utf8");
		expect(file).toBe("---\ndescription: Plan a trip.\n---\n\nCheck flights first.\n");
		expect(gbot!.memory!.listSkills().map((skill) => `${skill.name}:${skill.source}`)).toEqual([
			"weekly-report:config",
			"trip-planning:agent",
		]);

		// The owner reads a skill through the API; only the agent's own can be deleted, by the agent or the owner.
		const read = await api("/v1/memory/skills/trip-planning");
		expect(await read.json()).toEqual({
			name: "trip-planning",
			description: "Plan a trip.",
			source: "agent",
			body: "Check flights first.",
			files: [],
		});
		expect((await api("/v1/memory/skills/nope")).status).toBe(404);
		expect((await api("/v1/memory/skills/weekly-report", { method: "DELETE" })).status).toBe(409);
		expect(await ask("Forget the weekly report")).toContain("weekly-report is a skill from the config");

		const deleting = (async () => ask("Forget trip planning"))();
		let second: string | undefined;
		const until = Date.now() + 5000;
		while (second === undefined && Date.now() < until) {
			second = (await gbot!.approvals.list()).find((request) => request.status === "pending")?.code;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect((await gbot!.approvals.get(second as string))?.tool).toBe("skill_delete");
		await gbot!.approvals.decide(second as string, "approve", "api");
		expect(await deleting).toBe("Deleted skill trip-planning.");
		await expect(stat(join(dir, "skills", "rememberer", "trip-planning.md"))).rejects.toThrow();
		expect(gbot!.memory!.listSkills().map((skill) => skill.name)).toEqual(["weekly-report"]);
	});

	it("edits a skill in place with approval, keeps each old version, and restores one", async () => {
		await mkdir(join(dir, "skills", "rememberer"), { recursive: true });
		const file = join(dir, "skills", "rememberer", "report.md");
		await writeFile(file, "---\ndescription: Weekly report.\n---\n\n1. List what got done.\n2. Send it.\n");
		const { models } = scripted([
			[{ tool: "skill_edit", args: { name: "report", old_text: "nothing like this", new_text: "x" } }],
			[
				{
					tool: "skill_edit",
					args: { name: "report", old_text: "2. Send it.", new_text: "2. Add what comes next.\n3. Send it." },
				},
			],
		]);
		await start(models);
		expect(await ask("Fix the report skill")).toContain("old_text is not in skill report");
		const editing = (async () => ask("Fix it properly"))();
		let code: string | undefined;
		const deadline = Date.now() + 5000;
		while (code === undefined && Date.now() < deadline) {
			code = (await gbot!.approvals.list()).find((request) => request.status === "pending")?.code;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const request = await gbot!.approvals.get(code as string);
		expect(request?.tool).toBe("skill_edit");
		expect(request?.args).toMatchObject({
			old_text: "2. Send it.",
			new_text: "2. Add what comes next.\n3. Send it.",
		});
		await gbot!.approvals.decide(code as string, "approve", "api");
		expect(await editing).toBe("Edited skill report.");
		expect(await readFile(file, "utf8")).toBe(
			"---\ndescription: Weekly report.\n---\n\n1. List what got done.\n2. Add what comes next.\n3. Send it.\n",
		);

		const history = (await (await api("/v1/memory/skills/report/history")).json()) as {
			versions: { id: string; at: string; body: string }[];
		};
		expect(history.versions.map((version) => version.body)).toEqual(["1. List what got done.\n2. Send it."]);
		expect(history.versions[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

		// The owner restores the old version; the edited one goes into the history in turn.
		const id = history.versions[0]?.id as string;
		const restored = await api("/v1/memory/skills/report/restore", {
			method: "POST",
			body: JSON.stringify({ version: id }),
		});
		expect(await restored.json()).toEqual({ restored: "report", version: id });
		expect(gbot!.memory!.getSkill("report")?.body).toBe("1. List what got done.\n2. Send it.");
		expect((await gbot!.memory!.skillHistory("report")).map((version) => version.body)).toEqual([
			"1. List what got done.\n2. Add what comes next.\n3. Send it.",
			"1. List what got done.\n2. Send it.",
		]);
		expect(
			(await api("/v1/memory/skills/report/restore", { method: "POST", body: JSON.stringify({ version: "nope" }) }))
				.status,
		).toBe(404);

		// A deleted skill keeps its history and comes back from it.
		await api("/v1/memory/skills/report", { method: "DELETE" });
		const memory = (await (await api("/v1/memory")).json()) as { skills: unknown[]; deletedSkills: string[] };
		expect(memory.deletedSkills).toEqual(["report"]);
		const latest = (await gbot!.memory!.skillHistory("report"))[0]?.id as string;
		await api("/v1/memory/skills/report/restore", { method: "POST", body: JSON.stringify({ version: latest }) });
		expect(gbot!.memory!.getSkill("report")?.body).toBe("1. List what got done.\n2. Send it.");
		expect(await gbot!.memory!.deletedSkills()).toEqual([]);
	});

	it("counts skill use, archives skills left unused, never a pinned one, and restores them", async () => {
		const own = join(dir, "skills", "rememberer");
		await mkdir(own, { recursive: true });
		for (const name of ["stale", "pinned", "used"]) {
			await writeFile(join(own, `${name}.md`), `---\ndescription: The ${name} way.\n---\n\nDo it ${name}.\n`);
		}
		const day = 24 * 60 * 60 * 1000;
		const start0 = Date.parse("2026-03-02T09:00:00Z");
		let time = start0;
		const { models } = scripted([
			[{ tool: "skill_load", args: { name: "used" } }],
			[{ tool: "skill_delete", args: { name: "pinned" } }],
		]);
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: "127.0.0.1:0", token: API_TOKEN },
					router: { batchMs: 0 },
					memory: { archiveSkillsAfterDays: 30 },
				},
				dir,
				join(dir, "gbot.config.ts"),
			),
			{ models, storage: new MemoryStorage(), now: () => time },
		);
		const memory = gbot.memory!;
		// Each skill starts its count of unused days when the server first sees it.
		expect(await memory.skillUse()).toEqual({
			stale: { lastUsed: "2026-03-02T09:00:00.000Z", uses: 0 },
			pinned: { lastUsed: "2026-03-02T09:00:00.000Z", uses: 0 },
			used: { lastUsed: "2026-03-02T09:00:00.000Z", uses: 0 },
		});

		const pin = await api("/v1/memory/skills/pinned/pin", { method: "PUT", body: JSON.stringify({ pinned: true }) });
		expect(await pin.json()).toEqual({ name: "pinned", pinned: true });
		expect((await api("/v1/memory/skills/nope/pin", { method: "PUT", body: '{"pinned":true}' })).status).toBe(404);
		expect((await api("/v1/memory/skills/pinned/pin", { method: "PUT", body: '{"pinned":1}' })).status).toBe(400);

		time = start0 + 20 * day;
		expect(await ask("Use the used skill")).toContain("Do it used.");
		expect(await ask("Delete the pinned skill")).toBe("The owner pinned pinned; only the owner removes it.");

		// Thirty days on, only the skill nobody loaded or pinned is archived: deleted, with its history kept.
		time = start0 + 31 * day;
		expect(await memory.archiveUnused()).toEqual(["stale"]);
		expect(memory.listSkills().map((skill) => skill.name)).toEqual(["pinned", "used"]);
		const listed = (await (await api("/v1/memory")).json()) as {
			deletedSkills: string[];
			skillUse: Record<string, { uses: number; lastUsed: string; pinned?: boolean; archivedAt?: string }>;
			logs: Record<string, Record<string, { text: string }>>;
		};
		expect(listed.deletedSkills).toEqual(["stale"]);
		expect(listed.skillUse.stale?.archivedAt).toBe("2026-04-02T09:00:00.000Z");
		expect(listed.skillUse.used).toEqual({ lastUsed: "2026-03-22T09:00:00.000Z", uses: 1 });
		expect(listed.skillUse.pinned?.pinned).toBe(true);
		expect(Object.values(listed.logs["2026-04-02"] ?? {}).map((entry) => entry.text)).toEqual([
			"Archived skill stale: not used for 30 days. The owner can restore it.",
		]);

		// Restoring brings it back with a fresh count; unpinning lets the pinned one go in turn.
		const version = (await memory.skillHistory("stale"))[0]?.id as string;
		await api("/v1/memory/skills/stale/restore", { method: "POST", body: JSON.stringify({ version }) });
		expect((await memory.skillUse()).stale).toEqual({ lastUsed: "2026-04-02T09:00:00.000Z", uses: 0 });
		await api("/v1/memory/skills/pinned/pin", { method: "PUT", body: JSON.stringify({ pinned: false }) });
		time = start0 + 52 * day;
		expect(await memory.archiveUnused()).toEqual(["pinned", "used"]);
	});

	it("lets the owner delete a skill the agent wrote through the API", async () => {
		await mkdir(join(dir, "skills", "rememberer"), { recursive: true });
		await writeFile(join(dir, "skills", "rememberer", "old.md"), "---\ndescription: Old way.\n---\n\nDo it.\n");
		await start(scripted([]).models);
		expect(gbot!.memory!.listSkills().map((skill) => `${skill.name}:${skill.source}`)).toEqual(["old:agent"]);
		const deleted = await api("/v1/memory/skills/old", { method: "DELETE" });
		expect(await deleted.json()).toEqual({ deleted: "old" });
		await expect(stat(join(dir, "skills", "rememberer", "old.md"))).rejects.toThrow();
		expect((await api("/v1/memory/skills/old")).status).toBe(404);
	});

	it("loads skill folders, reads their files and copies them to the agent's computer", async () => {
		const billing = join(dir, "skills", "billing");
		await mkdir(join(billing, "Invoice Review", "reference"), { recursive: true });
		await mkdir(join(billing, "Invoice Review", "scripts"));
		await writeFile(
			join(billing, "Invoice Review", "SKILL.md"),
			"---\nname: invoice-review\ndescription: >\n  Check an invoice's totals and VAT\n  before it is paid.\n" +
				"allowed-tools: Bash\n---\n\n# Invoice review\n\nRun scripts/total.sh, then see reference/vat.md.\n",
		);
		await writeFile(join(billing, "Invoice Review", "reference", "vat.md"), "Italy: 22%.\n");
		await writeFile(join(billing, "Invoice Review", "scripts", "total.sh"), "#!/bin/sh\necho 122\n", { mode: 0o755 });
		await writeFile(join(billing, "Invoice Review", "scripts", "logo.bin"), Buffer.from([1, 0, 2]));
		await writeFile(join(billing, "Invoice Review", ".DS_Store"), "hidden");
		await mkdir(join(billing, "notes")); // no SKILL.md: not a skill
		await writeFile(join(billing, "notes", "todo.md"), "Later.");
		await mkdir(join(dir, "skills", "travel"), { recursive: true });
		await writeFile(
			join(dir, "skills", "travel", "packing.md"),
			'---\ndescription: "Pack for a trip."\n---\n\nSocks.\n',
		);

		const { models, prompts } = scripted([
			[{ tool: "skill_load", args: { name: "invoice-review" } }],
			[{ tool: "skill_load", args: { name: "invoice-review", file: "./reference/vat.md" } }],
			[{ tool: "skill_load", args: { name: "invoice-review", file: "../../travel/packing.md" } }],
			[{ tool: "skill_load", args: { name: "invoice-review", file: "scripts/logo.bin" } }],
			[{ tool: "skill_copy", args: { name: "invoice-review" } }],
			[{ tool: "skill_copy", args: { name: "packing" } }],
		]);
		await start(models, { memory: { skills: ["skills/billing", "skills/travel"] } });
		const files = ["reference/vat.md", "scripts/logo.bin", "scripts/total.sh"];
		expect(await ask("Review this invoice")).toBe(
			"# Invoice review\n\nRun scripts/total.sh, then see reference/vat.md.\n\n---\n" +
				"Files that come with this skill:\n- reference/vat.md\n- scripts/logo.bin\n- scripts/total.sh\n" +
				"Read one with skill_load (name and file). To run a script or open a file with your own tools, first copy " +
				"the skill to your computer with skill_copy; the files are then in skills/invoice-review/.",
		);
		expect(prompts[0]).toContain("- invoice-review: Check an invoice's totals and VAT before it is paid.");
		expect(prompts[0]).toContain("- packing: Pack for a trip.");
		expect(await ask("What is the VAT?")).toBe("Italy: 22%.\n");
		expect(await ask("Read another skill's file")).toContain(
			"Skill invoice-review has no file ../../travel/packing.md.",
		);
		expect(await ask("Read the logo")).toContain("scripts/logo.bin is not text.");

		const copied = await ask("Run the script");
		const target = /^Copied skill invoice-review to (\S+) /.exec(copied)?.[1] as string;
		expect(copied).toContain("SKILL.md and 3 files.");
		expect(target.startsWith(join(dir, "computer"))).toBe(true);
		expect(await readFile(join(target, "reference", "vat.md"), "utf8")).toBe("Italy: 22%.\n");
		expect(await readFile(join(target, "SKILL.md"), "utf8")).toContain("name: invoice-review");
		expect((await stat(join(target, "scripts", "total.sh"))).mode & 0o111).not.toBe(0);
		expect((await stat(join(target, "reference", "vat.md"))).mode & 0o111).toBe(0);
		expect([...(await readFile(join(target, "scripts", "logo.bin")))]).toEqual([1, 0, 2]);
		expect(await ask("Copy the packing skill")).toBe("Skill packing has no files to copy; skill_load has all of it.");

		const listed = (await (await api("/v1/memory")).json()) as { skills: unknown[] };
		expect(listed.skills).toEqual([
			{
				name: "invoice-review",
				description: "Check an invoice's totals and VAT before it is paid.",
				source: "config",
				files,
			},
			{ name: "packing", description: "Pack for a trip.", source: "config", files: [] },
		]);
	});

	it("refuses two skills with one name, and a skill folder with a bad name", async () => {
		await mkdir(join(dir, "skills", "weekly-report"), { recursive: true });
		await writeFile(join(dir, "skills", "weekly-report", "SKILL.md"), "# Weekly report\n");
		await writeFile(join(dir, "skills", "weekly-report.md"), "# Weekly report\n");
		const { models } = scripted([]);
		await expect(start(models, { memory: { skills: "skills" } })).rejects.toThrow(
			/two skills are named weekly-report/,
		);
		await rm(join(dir, "skills", "weekly-report.md"));
		await writeFile(join(dir, "skills", "weekly-report", "SKILL.md"), "---\nname: Weekly Report\n---\n\nSteps.\n");
		await expect(start(scripted([]).models, { memory: { skills: "skills" } })).rejects.toThrow(
			/the skill's name is "Weekly Report"/,
		);
	});

	it("is off with memory: false", async () => {
		const { models, prompts } = scripted([["answer"]]);
		await start(models, { memory: false });
		await ask("Hi");
		expect(gbot!.memory).toBeUndefined();
		expect(prompts[0]).not.toContain("Core profile");
		expect((await api("/v1/memory")).status).toBe(404);
	});

	it("renders the memory section and reads skill files", () => {
		const now = Date.parse("2026-11-03T12:00:00Z");
		const text = renderMemory(
			{
				profile: "",
				logs: {
					"2026-10-01": { a: { at: "2026-10-01T09:00:00Z", text: "ancient" } },
					"2026-11-02": { b: { at: "2026-11-02T08:30:00Z", text: "yesterday" } },
				},
				scratch: {
					gone: { text: "expired", expiresAt: "2026-11-01T00:00:00Z" },
					live: { text: "still here", expiresAt: "2026-11-05T00:00:00Z" },
				},
			},
			3,
			"UTC",
			now,
		) as string;
		expect(text).toContain("2026-11-02:\n- 08:30 yesterday");
		expect(text).not.toContain("ancient");
		expect(text).toContain("- live (until 2026-11-05): still here");
		expect(text).not.toContain("expired");
		expect(text).toContain("Today is 2026-11-03.");
		expect(dateIn(Date.parse("2026-11-03T02:00:00Z"), "America/Los_Angeles")).toBe("2026-11-02");
		expect(parseSkill("x", "# Do the thing\n\nSteps.")).toMatchObject({
			description: "Do the thing",
			body: "# Do the thing\n\nSteps.",
		});
		expect(
			parseSkill(
				"x",
				"---\nname: y\ndescription: |\n  Fill in a form.\n  Use it for PDFs.\nlicense: MIT\n---\nSteps.\n",
			),
		).toEqual({
			name: "x",
			description: "Fill in a form. Use it for PDFs.",
			body: "Steps.",
			source: "config",
			files: [],
		});
		expect(parseSkill("x", "---\ndescription: 'Quoted: with a colon'\n---\nSteps.").description).toBe(
			"Quoted: with a colon",
		);
	});
});
