// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type MicrovmComputer, microvmComputer, type TestVm, testVm } from "../src/index.ts";

const target = (conversationId: string) => ({ conversationId }) as never;

describe("microvmComputer", () => {
	let root: string;
	let vm: TestVm;
	let computer: MicrovmComputer;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "gbot-microvm-"));
		vm = testVm({ root });
	});
	afterEach(async () => {
		await computer?.close();
		await rm(root, { recursive: true, force: true });
	});

	it("boots the machine at the first use, not before", async () => {
		computer = microvmComputer(vm, { idleTimeoutMs: 0 });
		expect(vm.starts).toBe(0);
		expect(computer.running).toBe(false);
		const env = await computer(target("conv-a"));
		expect(vm.starts).toBe(1);
		expect(computer.running).toBe(true);
		expect(env.cwd).toBe(join(root, "conv-a"));
		expect(env.id).toBe("gbot-vm:test-vm");
	});

	it("runs an account's tools in that account's home, on the same machine", async () => {
		computer = microvmComputer(vm, { idleTimeoutMs: 0 });
		const own = await computer(target("conv-a"));
		const ann = await computer.forAccount("gbot-ann")(target("conv-a"));
		expect(computer.running).toBe(true);
		expect(ann.cwd).toBe(join(root, "home", "gbot-ann", "conversations", "conv-a"));
		expect(ann.id).toBe("gbot-vm:test-vm:gbot-ann");
		expect(own.cwd).toBe(join(root, "conv-a"));
		expect(() => computer.forAccount("Root!")).toThrow("not a Linux account name");
		const result = await ann.exec("pwd", {}, BACKGROUND_CONTEXT);
		expect(result.ok && result.value.exitCode).toBe(0);
	});

	it("gives each conversation its own directory and runs commands there", async () => {
		computer = microvmComputer(vm, { idleTimeoutMs: 0 });
		const a = await computer(target("conv-a"));
		const b = await computer(target("conv/b"));
		expect(b.cwd).toBe(join(root, "conv_b"));
		expect((await a.writeFile("note.txt", "from a\n", BACKGROUND_CONTEXT)).ok).toBe(true);
		let output = "";
		const result = await a.exec(
			"cat note.txt; pwd",
			{
				onOutput: (text) => {
					output += text;
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(result.ok && result.value.exitCode).toBe(0);
		expect(output).toBe(`from a\n${a.cwd}\n`);
		const inB = await b.exists("note.txt", BACKGROUND_CONTEXT);
		expect(inB.ok && inB.value).toBe(false);
	});

	it("stops when idle and boots again on the next use, with its files kept", async () => {
		computer = microvmComputer(vm, { idleTimeoutMs: 100, idle: "stop" });
		const env = await computer(target("conv-a"));
		await env.writeFile("kept.txt", "still here", BACKGROUND_CONTEXT);
		await waitFor(() => vm.stops === 1);
		expect(computer.running).toBe(false);

		const again = await computer(target("conv-a"));
		expect(vm.starts).toBe(2);
		const text = await again.readTextFile("kept.txt", BACKGROUND_CONTEXT);
		expect(text.ok && text.value).toBe("still here");
	});

	it("does not stop while a command is still running", async () => {
		computer = microvmComputer(vm, { idleTimeoutMs: 100 });
		const env = await computer(target("conv-a"));
		const result = await env.exec("sleep 0.5; echo done", undefined, BACKGROUND_CONTEXT);
		expect(result.ok && result.value.exitCode).toBe(0);
		expect(vm.suspends).toBe(0);
		await waitFor(() => vm.suspends === 1);
	});

	it("saves the machine when idle and restores it on the next use", async () => {
		computer = microvmComputer(vm, { idleTimeoutMs: 100 });
		const env = await computer(target("conv-a"));
		await env.writeFile("kept.txt", "still here", BACKGROUND_CONTEXT);
		await waitFor(() => vm.suspends === 1);
		expect(computer.running).toBe(false);
		expect(computer.suspended).toBe(true);
		expect(vm.stops).toBe(0);

		// An environment lasts until the machine is saved or stopped; pi-durable builds a new one for each tool call.
		const stale = await env.readTextFile("kept.txt", BACKGROUND_CONTEXT);
		expect(stale.ok).toBe(false);
		expect(vm.restores).toBe(0);
		const again = await computer(target("conv-a"));
		expect(vm.restores).toBe(1);
		expect(computer.suspended).toBe(false);
		const text = await again.readTextFile("kept.txt", BACKGROUND_CONTEXT);
		expect(text.ok && text.value).toBe("still here");
	});

	it("stops a machine it cannot save, and boots cold when a restore fails", async () => {
		computer = microvmComputer(vm, { idleTimeoutMs: 0 });
		await computer.start();
		vm.failNextSuspend();
		await computer.suspend();
		expect([vm.suspends, vm.stops, computer.suspended]).toEqual([0, 1, false]);

		await computer.start();
		await computer.suspend();
		expect(computer.suspended).toBe(true);
		vm.failNextRestore();
		await computer.start();
		expect([vm.starts, vm.restores, computer.suspended, computer.running]).toEqual([3, 0, false, true]);
	});

	it("suspend() saves whatever idle says, and stop() discards a saved machine", async () => {
		computer = microvmComputer(vm, { idleTimeoutMs: 0, idle: "stop" });
		await computer.start();
		await computer.suspend();
		expect([vm.suspends, vm.saved]).toEqual([1, true]);
		await computer.stop();
		expect([vm.stops, vm.saved, computer.suspended]).toEqual([1, false, false]);
		await computer(target("conv-a"));
		expect([vm.starts, vm.restores]).toEqual([2, 0]);
		// With idle: "stop", close() stops.
		await computer.close();
		expect([vm.suspends, vm.stops]).toEqual([1, 2]);
	});

	it("stops a machine that has no suspend(), whatever idle says", async () => {
		const plain = testVm({ root, name: "plain", snapshots: false });
		computer = microvmComputer(plain, { idleTimeoutMs: 100 });
		await computer(target("conv-a"));
		await waitFor(() => plain.stops === 1);
		expect(computer.suspended).toBe(false);
		await computer.suspend();
		expect(plain.stops).toBe(1);
	});

	it("start() boots ahead of the first tool call, and stop() shuts the machine down", async () => {
		computer = microvmComputer(vm, { idleTimeoutMs: 0 });
		await computer.start();
		expect(vm.starts).toBe(1);
		await computer.stop();
		expect(vm.stops).toBe(1);
		expect(computer.running).toBe(false);
		await computer(target("conv-a"));
		expect(vm.starts).toBe(2);
	});

	it("logs boots and shutdowns", async () => {
		const lines: string[] = [];
		computer = microvmComputer(vm, { idleTimeoutMs: 0, onLog: (text) => lines.push(text) });
		await computer.start();
		await computer.close();
		expect(lines.join("")).toMatch(
			/^test-vm: up in \d+ ms\ntest-vm: suspending \(closing\)\ntest-vm: saved in \d+ ms\n$/,
		);
		await computer.stop();
		expect(lines.at(-1)).toBe("test-vm: stopping (asked to stop)\n");
	});
});

// pi-durable's own checks for an ExecutionEnv, run against the computer's environment on the test VM.
registerEnvConformance(
	{ describe, expect, it },
	"microvmComputer on testVm",
	async (use) => {
		const root = await mkdtemp(join(tmpdir(), "gbot-microvm-conformance-"));
		const computer = microvmComputer(testVm({ root }), { idleTimeoutMs: 0 });
		try {
			await use(await computer(target("conformance")));
		} finally {
			await computer.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	{ listFiles: true },
);

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await new Promise((wake) => setTimeout(wake, 20));
	}
}
