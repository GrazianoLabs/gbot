import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
	});
});
