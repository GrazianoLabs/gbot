// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const dir = join(import.meta.dirname, "..", "infra", "firecracker");
const script = join(dir, "setup.sh");

/**
 * Only the steps that touch nothing run here: no downloads, no sudo, no KVM. The full run (install, network, tools,
 * smoke) is done on the Firecracker host itself; see the Programmer's Manual, section 10.
 */
describe.skipIf(process.platform !== "linux")("infra/firecracker/setup.sh", () => {
	let home: string;

	beforeAll(async () => {
		home = await mkdtemp(join(tmpdir(), "gbot-fc-"));
	});
	afterAll(async () => {
		await rm(home, { recursive: true, force: true });
	});

	async function setup(args: string[], env: Record<string, string> = {}) {
		try {
			const { stdout, stderr } = await run("bash", [script, ...args], {
				env: { ...process.env, GBOT_FC_HOME: home, ...env },
				timeout: 20_000,
			});
			return { code: 0, out: stdout + stderr };
		} catch (error) {
			const failed = error as { code?: number; stdout?: string; stderr?: string };
			return { code: failed.code ?? -1, out: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
		}
	}

	it("pins every download to a SHA-256", async () => {
		const versions = await readFile(join(dir, "versions.env"), "utf8");
		expect(versions).toMatch(/^FIRECRACKER_VERSION=v\d+\.\d+\.\d+$/m);
		expect(versions).toMatch(/^NODE_VERSION=v22\.\d+\.\d+$/m);
		expect(versions).toMatch(/^CHROME_VERSION=\d+\.\d+\.\d+\.\d+$/m);
		for (const name of [
			"FIRECRACKER_TGZ_SHA256",
			"GUEST_KERNEL_SHA256",
			"GUEST_ROOTFS_SHA256",
			"NODE_TARBALL_SHA256",
			"CHROME_ZIP_SHA256",
		]) {
			expect(versions).toMatch(new RegExp(`^${name}=[0-9a-f]{64}$`, "m"));
		}
	});

	it("prints usage", async () => {
		const { code, out } = await setup(["help"]);
		expect(code).toBe(0);
		expect(out).toContain("Usage:");
		expect(out).toContain("network-down");
		expect(out).toMatch(/^ {2}tools {9}build the tools image/m);
		expect(out).toMatch(/^ {2}desktop {7}build the desktop image/m);
		expect(out).toMatch(/^ {2}smoke desktop /m);
		expect(out).toMatch(/^ {2}jailer {8}let .+ run microVMs under Firecracker's jailer/m);
		expect(out).toMatch(/^ {2}jailer-down {3}undo what 'jailer' did/m);
		expect((await setup(["no-such-command"])).code).toBe(2);
	});

	it("check reports a missing KVM device and fails", async () => {
		const { code, out } = await setup(["check"], { GBOT_FC_KVM_DEVICE: "/nonexistent/kvm" });
		expect(code).toBe(1);
		expect(out).toContain("FAIL  /nonexistent/kvm not found");
		expect(out).toContain("Fix the failures above");
	});

	it.each(["smoke", "smoke desktop", "tools", "desktop", "jailer"])(
		"%s refuses to run before install",
		async (command) => {
			const { code, out } = await setup(command.split(" "));
			expect(code).toBe(1);
			expect(out).toContain(`run '${script} install' first`);
		},
	);

	it("network rejects host and guest addresses outside one /30 before changing anything", async () => {
		const { code, out } = await setup(["network"], { GBOT_FC_GUEST_IP: "172.16.0.9" });
		expect(code).toBe(1);
		expect(out).toContain("must be two addresses in one /30");
	});

	it("network rejects a bad number or name of tap devices before changing anything", async () => {
		for (const taps of ["0", "100", "four", "1;id"]) {
			const { code, out } = await setup(["network"], { GBOT_FC_TAPS: taps });
			expect(code).toBe(1);
			expect(out).toContain("GBOT_FC_TAPS must be a number from 1 to 99");
		}
		const { code, out } = await setup(["network"], { GBOT_FC_TAP_PREFIX: "../tap" });
		expect(code).toBe(1);
		expect(out).toContain("GBOT_FC_TAP_PREFIX must be a short lowercase name");
	});

	it("passes shellcheck", async (context) => {
		const found = await run("shellcheck", ["--version"]).then(
			() => true,
			() => false,
		);
		if (!found) context.skip();
		await run("shellcheck", [
			"-x",
			script,
			join(dir, "desktop", "install.sh"),
			join(dir, "desktop", "files", "usr", "local", "bin", "gbot-chrome"),
			join(dir, "desktop", "files", "usr", "local", "lib", "gbot", "wait-for-display"),
		]);
	});
});
