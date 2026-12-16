// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimTap, DEFAULT_TAP, tapPool } from "../src/index.ts";

let dir: string;
let home: string;
let sysNet: string;
const uid = 1000;

/** A fake /sys/class/net entry: a tap device owned by `owner`. */
async function device(name: string, owner = uid): Promise<void> {
	await mkdir(join(sysNet, name), { recursive: true });
	await writeFile(join(sysNet, name, "owner"), `${owner}\n`);
}

/** A machine's state directory, which holds its lease while it exists. */
async function machine(name: string): Promise<string> {
	const stateDir = join(dir, name);
	await mkdir(stateDir, { recursive: true });
	return stateDir;
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "gbot-taps-"));
	home = join(dir, "home");
	sysNet = join(dir, "net");
	await mkdir(home);
	await writeFile(
		join(home, "taps"),
		"gbot-tap0 172.16.0.1 172.16.0.2\ngbot-tap1 172.16.0.5 172.16.0.6\ngbot-tap2 172.16.0.9 172.16.0.10\n",
	);
	for (const name of ["gbot-tap0", "gbot-tap1", "gbot-tap2"]) await device(name);
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("tapPool", () => {
	it("lists the devices from <home>/taps that exist and belong to the user", async () => {
		await device("gbot-tap2", 0);
		const pool = await tapPool(home, { sysNet, uid });
		expect(pool.map((link) => link.tap)).toEqual(["gbot-tap0", "gbot-tap1"]);
		expect(pool[1]).toEqual({ tap: "gbot-tap1", hostIp: "172.16.0.5", guestIp: "172.16.0.6" });
	});

	it("falls back to gbot-tap0 on a host set up before the pool", async () => {
		await rm(join(home, "taps"));
		expect(await tapPool(home, { sysNet, uid })).toEqual([DEFAULT_TAP]);
	});
});

describe("claimTap", () => {
	it("gives each machine its own device and keeps it for that machine", async () => {
		const pool = await tapPool(home, { sysNet, uid });
		const a = await machine("a");
		const b = await machine("b");
		expect((await claimTap(home, a, pool)).tap).toBe("gbot-tap0");
		expect((await claimTap(home, b, pool)).tap).toBe("gbot-tap1");
		expect((await claimTap(home, a, pool)).tap).toBe("gbot-tap0");
		expect((await readFile(join(home, "leases", "gbot-tap1"), "utf8")).trim()).toBe(b);
	});

	it("takes the preferred device when it is free", async () => {
		const pool = await tapPool(home, { sysNet, uid });
		expect((await claimTap(home, await machine("a"), pool, "gbot-tap2")).tap).toBe("gbot-tap2");
	});

	it("frees the device of a machine whose state directory is gone", async () => {
		const pool = await tapPool(home, { sysNet, uid });
		const gone = await machine("gone");
		await claimTap(home, gone, pool, "gbot-tap0");
		await rm(gone, { recursive: true });
		expect((await claimTap(home, await machine("new"), pool, "gbot-tap0")).tap).toBe("gbot-tap0");
	});

	it("says which machines hold every device", async () => {
		const pool = await tapPool(home, { sysNet, uid });
		for (const name of ["a", "b", "c"]) await claimTap(home, await machine(name), pool);
		await expect(claimTap(home, await machine("d"), pool)).rejects.toThrow(/every tap device is held.*GBOT_FC_TAPS/);
	});

	it("refuses when the user owns no device", async () => {
		await expect(claimTap(home, await machine("a"), [])).rejects.toThrow(/setup.sh network/);
	});
});
