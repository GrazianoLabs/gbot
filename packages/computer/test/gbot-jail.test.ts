// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const helper = fileURLToPath(new URL("../../../infra/firecracker/gbot-jail", import.meta.url));

/**
 * gbot-jail runs as root, so it refuses anything it was not written to accept before it does anything at all. Without
 * sudo's variables it stops at the root check at the latest, even when run as root.
 */
async function refusal(...args: string[]): Promise<string> {
	const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
	try {
		await run("bash", [helper, ...args], { env });
	} catch (error) {
		return String((error as { stderr?: string }).stderr).trim();
	}
	throw new Error(`gbot-jail ${args.join(" ")} succeeded`);
}

describe("gbot-jail", () => {
	it("takes only its four commands, with exactly their arguments", async () => {
		expect(await refusal()).toMatch(/usage: gbot-jail check/);
		expect(await refusal("shell")).toMatch(/usage:/);
		expect(await refusal("check", "--exec-file", "/bin/sh")).toMatch(/usage:/);
		expect(await refusal("start", "gbot-0123456789ab", "/tmp", "512")).toMatch(/usage:/);
		expect(await refusal("start", "gbot-0123456789ab", "/tmp", "512", "boot", "--uid", "0")).toMatch(/usage:/);
		expect(await refusal("start", "gbot-0123456789ab", "/tmp", "512", "shell")).toMatch(/usage:/);
		expect(await refusal("cleanup")).toMatch(/usage:/);
		expect(await refusal("cleanup", "gbot-0123456789ab", "x")).toMatch(/usage:/);
		expect(await refusal("sweep", "/")).toMatch(/usage:/);
	});

	it("refuses an ID that is not a gbot machine's, which could name another path", async () => {
		expect(await refusal("start", "../../etc", "/tmp", "512", "boot")).toMatch(/not a gbot machine ID/);
		expect(await refusal("start", "gbot-0123456789AB", "/tmp", "512", "boot")).toMatch(/not a gbot machine ID/);
		expect(await refusal("start", "other-0123456789ab", "/tmp", "512", "boot")).toMatch(/not a gbot machine ID/);
		expect(await refusal("cleanup", "../../etc")).toMatch(/not a gbot machine ID/);
		expect(await refusal("cleanup", "gbot-0123456789ab/..")).toMatch(/not a gbot machine ID/);
	});

	it("refuses a memory size that is not a plain number of MiB", async () => {
		for (const mem of ["64", "0512", "1e9", "512; id", ""]) {
			expect(await refusal("start", "gbot-0123456789ab", "/tmp", mem, "boot")).toMatch(/128 MiB or more/);
		}
	});

	it("runs only as root, through sudo", async () => {
		expect(await refusal("check")).toMatch(/needs root|run it with sudo/);
		expect(await refusal("start", "gbot-0123456789ab", "/tmp", "512", "boot")).toMatch(/needs root|run it with sudo/);
		expect(await refusal("cleanup", "gbot-0123456789ab")).toMatch(/needs root|run it with sudo/);
		expect(await refusal("sweep")).toMatch(/needs root|run it with sudo/);
	});
});
