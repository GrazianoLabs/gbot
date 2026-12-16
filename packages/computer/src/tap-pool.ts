// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The tap devices that `infra/firecracker/setup.sh network` makes, and which microVM holds which.
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** One tap device and the /30 on it: the host's end and the guest's. */
export interface TapLink {
	readonly tap: string;
	readonly hostIp: string;
	readonly guestIp: string;
}

/** What `setup.sh network` made before it made several devices, and what a host without `<home>/taps` gets. */
export const DEFAULT_TAP: TapLink = { tap: "gbot-tap0", hostIp: "172.16.0.1", guestIp: "172.16.0.2" };

export interface TapPoolOptions {
	/** Where `/sys/class/net` is; for tests. */
	readonly sysNet?: string;
	/** The user that must own each device; default this process's. */
	readonly uid?: number;
}

/**
 * The tap devices in `<home>/taps` (one line each: name, host address, guest address) that exist and belong to this
 * user, in file order. Without the file, `gbot-tap0` with `172.16.0.1` and `172.16.0.2`, as `setup.sh` made it before.
 */
export async function tapPool(home: string, options: TapPoolOptions = {}): Promise<TapLink[]> {
	const sysNet = options.sysNet ?? "/sys/class/net";
	const uid = String(options.uid ?? process.getuid?.());
	const text = await readFile(join(home, "taps"), "utf8").catch(() => undefined);
	const links =
		text === undefined
			? [DEFAULT_TAP]
			: text
					.split("\n")
					.map((line) => line.trim().split(/\s+/))
					.filter((fields) => fields.length === 3 && fields[0] !== "")
					.map(([tap, hostIp, guestIp]) => ({ tap, hostIp, guestIp }) as TapLink);
	const owned: TapLink[] = [];
	for (const link of links) {
		const owner = await readFile(join(sysNet, link.tap, "owner"), "utf8").catch(() => "");
		if (owner.trim() === uid) owned.push(link);
	}
	return owned;
}

/**
 * Give the machine in `stateDir` a tap device from `pool`, and keep it for that machine until its `stateDir` is
 * deleted, so its guest address never changes and a saved machine can always be restored. A device is held by a lease,
 * `<home>/leases/<tap>`, which names the machine's `stateDir`; a lease whose `stateDir` is gone is free again.
 * `prefer` asks for one device first, such as the one a snapshot was made on. Throws when every device is held.
 */
export async function claimTap(
	home: string,
	stateDir: string,
	pool: readonly TapLink[],
	prefer?: string,
): Promise<TapLink> {
	if (pool.length === 0) {
		throw new Error("no tap device belongs to this user; run infra/firecracker/setup.sh network");
	}
	const leases = join(home, "leases");
	await mkdir(leases, { recursive: true });
	// A device this machine holds already.
	for (const link of pool) {
		if ((await holder(leases, link.tap)) === stateDir) return link;
	}
	const ordered = prefer === undefined ? pool : [...pool].sort((a, b) => rank(a, prefer) - rank(b, prefer));
	const held: string[] = [];
	for (const link of ordered) {
		const lease = join(leases, link.tap);
		const by = await holder(leases, link.tap);
		if (by !== undefined) {
			if (await exists(by)) {
				held.push(`${link.tap} (${by})`);
				continue;
			}
			// Its machine's directory is gone.
			await rm(lease, { force: true });
		}
		try {
			// `wx` fails if another process took it meanwhile.
			await writeFile(lease, `${stateDir}\n`, { flag: "wx" });
			return link;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			held.push(`${link.tap} (${(await holder(leases, link.tap)) ?? "another process"})`);
		}
	}
	throw new Error(
		`every tap device is held by another machine: ${held.join(", ")}. Delete a machine's state directory you no ` +
			`longer need, or make more devices with GBOT_FC_TAPS=<n> infra/firecracker/setup.sh network`,
	);
}

async function holder(leases: string, tap: string): Promise<string | undefined> {
	const text = await readFile(join(leases, tap), "utf8").catch(() => "");
	return text.trim() || undefined;
}

function rank(link: TapLink, prefer: string): number {
	return link.tap === prefer ? 0 : 1;
}

async function exists(path: string): Promise<boolean> {
	return await stat(path).then(
		() => true,
		() => false,
	);
}
