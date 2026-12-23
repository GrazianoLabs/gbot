// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentHost } from "../src/index.ts";
import { crashPolicy, crashyAgent, scriptedModels } from "./fixtures/crashy-agent.ts";

const child = join(import.meta.dirname, "fixtures", "crash-child.ts");

/** Start the child, wait until it prints `marker`, then SIGKILL it: no shutdown code runs. */
async function killDuring(path: string, mode: "model" | "tool" | "routed" | "before", marker: string): Promise<void> {
	const proc = spawn(process.execPath, [child, path, mode], {
		stdio: ["ignore", "pipe", "inherit"],
		env: { ...process.env, NODE_NO_WARNINGS: "1" },
	});
	await new Promise<void>((resolve, reject) => {
		let out = "";
		proc.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
			if (out.includes(marker)) resolve();
		});
		proc.on("exit", (code) => reject(new Error(`child exited with ${code} before printing ${marker}`)));
	});
	proc.removeAllListeners("exit");
	proc.kill("SIGKILL");
	const [, signal] = await once(proc, "exit");
	expect(signal).toBe("SIGKILL"); // killed mid-run, not exited on its own
}

describe("crash recovery", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-crash-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("dispatches once when killed before the routed provider claim", async () => {
		const path = join(dir, "before.sqlite");
		await killDuring(path, "before", "BEFORE_PROVIDER");
		const { faux, models } = scriptedModels([fauxAssistantMessage("first dispatch")]);
		const host = await AgentHost.open({
			agent: crashyAgent(async () => "unused"),
			models,
			modelPolicy: crashPolicy,
			storage: await openNodeSqliteStorage(path),
		});
		try {
			const [input] = await host.pending();
			expect(input?.requestId).toBe("job-1");
			expect(await host.waitForSubmission(input!.submissionId)).toMatchObject({
				status: "done",
				text: "first dispatch",
			});
			expect(faux.state.callCount).toBe(1);
		} finally {
			await host.close();
		}
	});
	it("stops an ambiguous routed attempt after a committed tool without replaying either", async () => {
		const path = join(dir, "routed.sqlite");
		await killDuring(path, "routed", "AFTER_TOOL");
		let steps = 0;
		const { faux, models } = scriptedModels([fauxAssistantMessage("unexpected")]);
		const host = await AgentHost.open({
			agent: crashyAgent(async () => String(++steps)),
			models,
			modelPolicy: crashPolicy,
			storage: await openNodeSqliteStorage(path),
		});
		try {
			const [input] = await host.pending();
			expect(input?.requestId).toBe("job-1");
			const result = await host.waitForSubmission(input!.submissionId);
			expect(result.status).not.toBe("done");
			expect(steps).toBe(0);
			expect(faux.state.callCount).toBe(0);
		} finally {
			await host.close();
		}
	});

	it("finishes a run whose process was killed during the model call", async () => {
		const path = join(dir, "crashy.sqlite");
		await killDuring(path, "model", "MODEL_CALLED");

		const { faux, models } = scriptedModels([fauxAssistantMessage("recovered after the model call")]);
		const host = await AgentHost.open({
			agent: crashyAgent(async () => "unused"),
			storage: await openNodeSqliteStorage(path),
			models,
		});
		const pending = await host.pending();
		expect(pending.map((input) => input.requestId)).toEqual(["job-1"]);
		expect(await host.waitForSubmission(pending[0]!.submissionId)).toMatchObject({
			status: "done",
			text: "recovered after the model call",
		});
		expect(faux.state.callCount).toBe(1);
		await host.close();
	});

	it("reruns a replay-safe tool whose process was killed mid-call, then finishes the run", async () => {
		const path = join(dir, "crashy.sqlite");
		await killDuring(path, "tool", "TOOL_STARTED");

		let steps = 0;
		const agent = crashyAgent(async () => {
			steps += 1;
			return "step done";
		});
		const { faux, models } = scriptedModels([
			(context) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("");
				return fauxAssistantMessage(`recovered: ${text}`);
			},
		]);
		const host = await AgentHost.open({ agent, storage: await openNodeSqliteStorage(path), models });
		const [input] = await host.pending();
		expect(input?.requestId).toBe("job-1");
		expect(await host.waitForSubmission(input!.submissionId)).toMatchObject({
			status: "done",
			text: "recovered: step done",
		});
		// The tool call was committed before the crash, so the model was not asked again; the tool ran once here.
		expect(steps).toBe(1);
		expect(faux.state.callCount).toBe(1);
		await host.close();
	});
});
