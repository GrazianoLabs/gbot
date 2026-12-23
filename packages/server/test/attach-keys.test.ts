// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// One key answers a request waiting for approval in `gbot attach`, against a real server with a scripted model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool, MemoryStorage } from "@earendil-works/pi-durable";
import type { Terminal } from "@earendil-works/pi-tui";
import { defineAgent, requireApproval } from "@gbot/sdk";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AttachClient,
	type AttachEvent,
	AttachView,
	type Gbot,
	resolveConfig,
	runAttach,
	startGbot,
} from "../src/index.ts";

const TOKEN = "attach-keys-token-0123456789";
let published: string[] = [];

const publish = requireApproval(
	defineTool({
		name: "publish",
		description: "Publish a post.",
		parameters: Type.Object({ text: Type.String() }),
		execute: async ({ text }) => {
			published.push(text);
			return { output: [{ type: "text", text: "Published." }] };
		},
	}),
);

const agent = defineAgent({ name: "poster", model: { provider: "faux", modelId: "faux-1" }, tools: [publish] });

/** Each message: publish every text of its round in one turn, then answer. */
function scripted(rounds: string[][]) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses(
		rounds.flatMap((posts, round) => [
			fauxAssistantMessage(
				posts.map((text, index) =>
					fauxToolCall("publish", { text, approval_reason: "Asked." }, { id: `c${round}${index}` }),
				),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done."),
		]),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

/** A terminal that renders nowhere and lets the test type. */
function fakeTerminal(): Terminal & { type(data: string): void } {
	let input: (data: string) => void = () => {};
	return {
		start: (onInput) => {
			input = onInput;
		},
		stop: () => {},
		drainInput: async () => {},
		write: () => {},
		columns: 100,
		rows: 40,
		kittyProtocolActive: false,
		moveBy: () => {},
		hideCursor: () => {},
		showCursor: () => {},
		clearLine: () => {},
		clearFromCursor: () => {},
		clearScreen: () => {},
		setTitle: () => {},
		setProgress: () => {},
		setProgramStatus: () => {},
		type: (data) => input(data),
	};
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((done) => setTimeout(done, 20));
	}
}

describe("gbot attach keys", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		published = [];
		vi.restoreAllMocks();
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	async function attached(rounds: string[][]) {
		dir = await mkdtemp(join(tmpdir(), "gbot-attach-keys-"));
		gbot = await startGbot(
			resolveConfig({
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				router: { batchMs: 0 },
				memory: false,
				helpers: false,
			}),
			{ models: scripted(rounds), storage: new MemoryStorage() },
		);
		vi.spyOn(console, "log").mockImplementation(() => {});
		// Server decisions can precede the terminal update. Keys act on the displayed queue.
		const apply = AttachView.prototype.apply;
		let visible = 0;
		vi.spyOn(AttachView.prototype, "apply").mockImplementation(function (this: AttachView, event) {
			apply.call(this, event);
			visible = this.waiting.length;
		});
		const terminal = fakeTerminal();
		const started = vi.spyOn(terminal, "start");
		const done = runAttach({ url: gbot.api.url, token: TOKEN, terminal });
		await until(async () => started.mock.calls.length > 0, "the terminal");
		const waiting = async (count: number) => until(async () => visible === count, `${count} requests`);
		return { terminal, done, waiting };
	}

	it("y approves the first request, n denies the next", async () => {
		const { terminal, done, waiting } = await attached([["one", "two"]]);
		const id = gbot!.router.accept({ channel: "http", text: "Post one and two" });
		await waiting(2);
		const [first, second] = await gbot!.approvals.list();
		terminal.type("y");
		await until(async () => (await gbot!.approvals.get(first!.code))?.status === "approved", "the approval");
		expect((await gbot!.approvals.get(second!.code))?.status).toBe("pending");
		await waiting(1);
		terminal.type("n");
		await gbot!.router.wait(id);
		expect(await gbot!.approvals.get(second!.code)).toMatchObject({ status: "denied", decidedBy: "api" });
		expect(published).toEqual([first!.args.text]);
		terminal.type("\x04");
		expect(await done).toBe(0);
	});

	it("a always allows the tool, approving the other request of it; Y approves all", async () => {
		const { terminal, done, waiting } = await attached([["one", "two"]]);
		const id = gbot!.router.accept({ channel: "http", text: "Post one and two" });
		await waiting(2);
		terminal.type("a");
		await gbot!.router.wait(id);
		expect(published.sort()).toEqual(["one", "two"]);
		expect((await gbot!.approvals.alwaysAllowed()).map((rule) => rule.tool)).toEqual(["publish"]);
		terminal.type("\x04");
		expect(await done).toBe(0);
	});

	it("Y approves every request waiting", async () => {
		const { terminal, done, waiting } = await attached([["one", "two", "three"]]);
		const id = gbot!.router.accept({ channel: "http", text: "Post three" });
		await waiting(3);
		terminal.type("Y");
		await gbot!.router.wait(id);
		expect(published.sort()).toEqual(["one", "three", "two"]);
		expect(await gbot!.approvals.alwaysAllowed()).toEqual([]);
		terminal.type("\x04");
		expect(await done).toBe(0);
	});
});

describe("gbot attach and requests decided elsewhere", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		published = [];
		if (dir) await rm(dir, { recursive: true, force: true });
	});

	it("hears a decision made on another surface, and a late answer gets the request as it stands", async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-attach-elsewhere-"));
		gbot = await startGbot(
			resolveConfig({
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				router: { batchMs: 0 },
				memory: false,
				helpers: false,
			}),
			{ models: scripted([["one"]]), storage: new MemoryStorage() },
		);
		const client = new AttachClient({ url: gbot.api.url, token: TOKEN });
		const events: AttachEvent[] = [];
		client.on((event) => events.push(event));
		await client.connect();
		const id = gbot.router.accept({ channel: "http", text: "Post one" });
		await until(() => events.some((e) => e.type === "approval" && e.request.status === "pending"), "the request");
		const code = (events.find((e) => e.type === "approval") as { request: { code: string } }).request.code;
		// Approved on the dashboard (the API): the terminal hears it.
		await gbot.approvals.decide(code, "approve", "api");
		await until(
			() => events.some((e) => e.type === "approval" && e.request.code === code && e.request.status === "approved"),
			"the decision",
		);
		await gbot.router.wait(id);
		expect(await client.decide(code, "deny")).toMatchObject({ code, status: "approved" });
		client.close();
	});
});
