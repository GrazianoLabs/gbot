// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type BrowserCall,
	type CdpBrowser,
	desktopBrowser,
	firecrackerComputer,
	firecrackerHome,
	firecrackerHostProblem,
	firecrackerVm,
	guestMac,
	type MicrovmComputer,
	microvmConfig,
} from "../src/index.ts";

const target = (conversationId: string) => ({ conversationId }) as never;

/** Firecracker's resident memory in MiB, for the measurements the snapshot tests print. */
async function firecrackerRss(stateDir: string): Promise<number> {
	const pid = (await readFile(join(stateDir, "firecracker.pid"), "utf8")).trim();
	const status = await readFile(`/proc/${pid}/status`, "utf8");
	return Math.round(Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024);
}

/** A snapshot's memory file: its size and the space it takes on disk, in MiB. */
async function memoryFile(stateDir: string): Promise<string> {
	const file = await stat(join(stateDir, "snapshot", "memory"));
	return `memory file ${Math.round(file.size / 2 ** 20)} MiB, ${Math.round((file.blocks * 512) / 2 ** 20)} MiB on disk`;
}

/** Run a shell command in the guest and return its output, failing on a non-zero exit. */
async function sh(env: ExecutionEnv, command: string): Promise<string> {
	let output = "";
	const result = await env.exec(
		command,
		{
			onOutput: (text) => {
				output += text;
			},
		},
		BACKGROUND_CONTEXT,
	);
	if (!result.ok) throw result.error;
	if (result.value.exitCode !== 0) throw new Error(`${command} exited with ${result.value.exitCode}: ${output}`);
	return output;
}

describe("firecracker config", () => {
	it("encodes the guest address in its MAC", () => {
		expect(guestMac("172.16.0.2")).toBe("06:00:ac:10:00:02");
		expect(() => guestMac("172.16.0")).toThrow("not an IPv4 address");
		expect(() => guestMac("172.16.0.256")).toThrow("not an IPv4 address");
	});

	it("builds Firecracker's config file", () => {
		expect(
			microvmConfig({
				kernel: "/fc/kernels/vmlinux-6.1.188",
				disk: "/state/disk.ext4",
				tap: "gbot-tap0",
				hostIp: "172.16.0.1",
				guestIp: "172.16.0.2",
				vcpus: 2,
				memMib: 512,
			}),
		).toEqual({
			"boot-source": {
				kernel_image_path: "/fc/kernels/vmlinux-6.1.188",
				boot_args: "console=ttyS0 reboot=k panic=1 ip=172.16.0.2::172.16.0.1:255.255.255.252::eth0:off",
			},
			drives: [{ drive_id: "rootfs", path_on_host: "/state/disk.ext4", is_root_device: true, is_read_only: false }],
			"network-interfaces": [{ iface_id: "eth0", guest_mac: "06:00:ac:10:00:02", host_dev_name: "gbot-tap0" }],
			"machine-config": { vcpu_count: 2, mem_size_mib: 512 },
		});
	});
});

describe("firecracker host checks", () => {
	let empty: string;
	beforeAll(async () => {
		empty = await mkdtemp(join(tmpdir(), "gbot-fc-empty-"));
	});
	afterAll(async () => {
		await rm(empty, { recursive: true, force: true });
	});

	it("names the setup step that is missing", async () => {
		expect(await firecrackerHostProblem({ home: empty })).toMatch(/setup\.sh install|needs Linux on x86_64/);
	});

	it("refuses to boot without an install, before touching anything", async () => {
		const vm = firecrackerVm({ home: empty, stateDir: join(empty, "state") });
		await expect(vm.start()).rejects.toThrow(/setup\.sh install|needs Linux on x86_64/);
	});

	it("names the setup step that builds a missing desktop image", async () => {
		const home = join(empty, "installed");
		await mkdir(join(home, "keys"), { recursive: true });
		for (const file of ["vmlinux", "rootfs.ext4", "keys/id_ed25519", "keys/known_hosts"]) {
			await writeFile(join(home, file), "");
		}
		expect(await firecrackerHostProblem({ home, image: "desktop" })).toMatch(
			/setup\.sh desktop|needs Linux on x86_64/,
		);
		expect(await firecrackerHostProblem({ home, image: join(empty, "no.ext4") })).toMatch(
			/no\.ext4 does not exist|needs Linux on x86_64/,
		);
	});

	it("names the setup step for the jailer", async () => {
		// An install whose Firecracker is not the one a set-up jailer runs, if one is set up here at all.
		const home = join(empty, "jailed");
		await mkdir(join(home, "keys"), { recursive: true });
		await mkdir(join(home, "bin"));
		for (const file of ["vmlinux", "rootfs.ext4", "keys/id_ed25519", "keys/known_hosts"]) {
			await writeFile(join(home, file), "");
		}
		await writeFile(join(home, "bin", "firecracker"), "#!/bin/sh\necho 'Firecracker v0.0.0-test'\n", { mode: 0o755 });
		expect(await firecrackerHostProblem({ home, jailer: true })).toMatch(/setup\.sh jailer|needs Linux on x86_64/);
	});

	it("refuses to boot a disk that was copied from another image", async () => {
		const stateDir = join(empty, "desktop-state");
		await mkdir(stateDir, { recursive: true });
		await writeFile(join(stateDir, "disk.ext4"), "");
		await writeFile(join(stateDir, "disk.image"), "rootfs\n");
		const vm = firecrackerVm({ home: empty, stateDir, image: "desktop" });
		await expect(vm.start()).rejects.toThrow(
			`${join(stateDir, "disk.ext4")} was copied from the rootfs image, but gbot-vm asks for desktop.`,
		);
	});
});

/**
 * Boots a real microVM. Runs only on a host prepared with infra/firecracker/setup.sh, when asked:
 *   GBOT_FC_TEST=1 pnpm vitest run packages/computer/test/firecracker.test.ts
 */
describe.runIf(process.env.GBOT_FC_TEST === "1")("firecrackerComputer on this host", () => {
	let stateDir: string;
	let computer: MicrovmComputer;
	const log: string[] = [];
	const options = () => ({
		stateDir,
		memMib: Number(process.env.GBOT_FC_MEM_MIB ?? 512),
		idleTimeoutMs: 0,
		// The tests save the machine when they mean to; teardown shuts it down.
		idle: "stop" as const,
		onLog: (text: string) => void log.push(text),
	});

	beforeAll(async () => {
		const problem = await firecrackerHostProblem();
		if (problem !== undefined) throw new Error(problem);
		stateDir = await mkdtemp(join(tmpdir(), "gbot-fc-state-"));
		computer = firecrackerComputer(options());
	});
	afterAll(async () => {
		await computer?.close();
		await rm(stateDir, { recursive: true, force: true });
	});

	it("boots, runs commands as root in the guest, and keeps files across a restart", async () => {
		const env = await computer(target("conv-a"));
		expect(env.cwd).toBe("/root/conversations/conv-a");
		let output = "";
		const result = await env.exec(
			"uname -r; id -u; pwd",
			{
				onOutput: (text) => {
					output += text;
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(result.ok && result.value.exitCode).toBe(0);
		expect(output).toBe("6.1.188\n0\n/root/conversations/conv-a\n");
		expect((await env.writeFile("kept.txt", "on the VM's disk", BACKGROUND_CONTEXT)).ok).toBe(true);

		await computer.stop();
		const again = await computer(target("conv-a"));
		const text = await again.readTextFile("kept.txt", BACKGROUND_CONTEXT);
		expect(text.ok && text.value).toBe("on the VM's disk");
	}, 180_000);

	it("runs an account's tools as that account, which cannot read root's or another account's files", async () => {
		const run = async (env: Awaited<ReturnType<typeof computer>>, command: string) => {
			let output = "";
			const result = await env.exec(
				command,
				{
					onOutput: (text) => {
						output += text;
					},
				},
				BACKGROUND_CONTEXT,
			);
			return { code: result.ok ? result.value.exitCode : -1, output };
		};
		const root = await computer(target("conv-a"));
		expect((await root.writeFile("secret.txt", "root's", BACKGROUND_CONTEXT)).ok).toBe(true);
		const ann = await computer.forAccount("gbot-ann")(target("conv-a"));
		expect(ann.cwd).toBe("/home/gbot-ann/conversations/conv-a");
		expect(await run(ann, "id -un; pwd; touch /srv/shared/from-ann")).toEqual({
			code: 0,
			output: "gbot-ann\n/home/gbot-ann/conversations/conv-a\n",
		});
		expect((await run(ann, "cat /root/conversations/conv-a/secret.txt")).code).not.toBe(0);
		const bob = await computer.forAccount("gbot-bob")(target("conv-a"));
		expect((await run(bob, "ls /home/gbot-ann")).code).not.toBe(0);
		expect((await run(bob, "ls /srv/shared")).output).toBe("from-ann\n");
	}, 180_000);

	it("adopts a VM that a previous process left running", async () => {
		await computer.start();
		// A second computer on the same state directory, as after a gbot restart.
		const next = firecrackerComputer(options());
		const env = await next(target("conv-a"));
		expect(log.join("")).toContain("adopting the running microVM");
		const text = await env.readTextFile("kept.txt", BACKGROUND_CONTEXT);
		expect(text.ok && text.value).toBe("on the VM's disk");
		await next.close();
	}, 180_000);

	it("saves the VM with its processes, restores it once, and boots cold after stop()", async () => {
		const env = await computer(target("conv-a"));
		// A process, and a file in /run, which is in memory: both are gone after a cold boot.
		await sh(env, "setsid sleep 100000 </dev/null >/dev/null 2>&1 & echo $! > /run/gbot-test.pid");
		const bootId = await sh(env, "cat /proc/sys/kernel/random/boot_id");

		let started = Date.now();
		await computer.suspend();
		const saved = Date.now() - started;
		expect(computer.suspended).toBe(true);
		const snapshot = join(stateDir, "snapshot");
		console.log(`[measure] ${options().memMib} MiB VM: saved in ${saved} ms; ${await memoryFile(stateDir)}`);
		expect((await readdir(snapshot)).sort()).toEqual(["memory", "snapshot.json", "vm.state"]);
		for (const file of ["memory", "vm.state", "snapshot.json"]) {
			expect((await stat(join(snapshot, file))).mode & 0o777).toBe(0o600);
		}
		expect(log.join("")).toMatch(/gbot-vm: saved in \d+ ms\n/);

		started = Date.now();
		const again = await computer(target("conv-a"));
		console.log(
			`[measure] restored and ready in ${Date.now() - started} ms; Firecracker RSS ${await firecrackerRss(stateDir)} MiB`,
		);
		expect(log.join("")).toContain("gbot-vm: restoring it from its snapshot\n");
		expect(await sh(again, "cat /proc/sys/kernel/random/boot_id")).toBe(bootId);
		expect(await sh(again, "kill -0 $(cat /run/gbot-test.pid) && echo alive")).toBe("alive\n");
		// Restored at most once: the files are gone as soon as Firecracker has loaded them.
		await expect(access(snapshot)).rejects.toThrow();
		// The guest's clock was set from the host's.
		const skew = Number(await sh(again, "date +%s")) - Date.now() / 1000;
		expect(Math.abs(skew)).toBeLessThan(5);

		await computer.suspend();
		await computer.stop();
		await expect(access(snapshot)).rejects.toThrow();
		started = Date.now();
		const cold = await computer(target("conv-a"));
		console.log(
			`[measure] cold boot ready in ${Date.now() - started} ms; Firecracker RSS ${await firecrackerRss(stateDir)} MiB`,
		);
		expect(await sh(cold, "cat /proc/sys/kernel/random/boot_id")).not.toBe(bootId);
		expect(await sh(cold, "test -e /run/gbot-test.pid || echo gone")).toBe("gone\n");
	}, 300_000);

	it("deletes a snapshot that does not fit the machine, and boots cold", async () => {
		await computer.start();
		await computer.suspend();
		// The same directory with more memory, as after a change to the agent's options.
		const bigger = firecrackerComputer({ ...options(), memMib: options().memMib + 256 });
		const env = await bigger(target("conv-a"));
		expect(log.join("")).toMatch(/its snapshot was made with memMib \d+, and this machine has \d+; deleting it/);
		await expect(access(join(stateDir, "snapshot"))).rejects.toThrow();
		const text = await env.readTextFile("kept.txt", BACKGROUND_CONTEXT);
		expect(text.ok && text.value).toBe("on the VM's disk");
		await bigger.stop();
	}, 300_000);
});

/**
 * Boots a real microVM under the jailer, when `setup.sh jailer` has set it up:
 *   GBOT_FC_TEST=1 pnpm vitest run packages/computer/test/firecracker.test.ts
 */
const jailerSetUp = await access("/usr/local/sbin/gbot-jail").then(
	() => true,
	() => false,
);
describe.runIf(process.env.GBOT_FC_TEST === "1" && jailerSetUp)("firecrackerComputer under the jailer", () => {
	let stateDir: string;
	let computer: MicrovmComputer;
	const log: string[] = [];
	const memMib = Number(process.env.GBOT_FC_MEM_MIB ?? 512);
	const options = (jailer = true) => ({
		stateDir,
		memMib,
		jailer,
		idleTimeoutMs: 0,
		idle: "stop" as const,
		onLog: (text: string) => void log.push(text),
	});

	beforeAll(async () => {
		const problem = await firecrackerHostProblem({ jailer: true });
		if (problem !== undefined) throw new Error(problem);
		stateDir = await mkdtemp(join(tmpdir(), "gbot-fc-jail-"));
		computer = firecrackerComputer(options());
	});
	afterAll(async () => {
		await computer?.close();
		await rm(stateDir, { recursive: true, force: true });
	});

	it("runs Firecracker as this user, in its own PID namespace, chroot and memory-capped cgroup", async () => {
		const started = Date.now();
		const env = await computer(target("conv-j"));
		console.log(`[measure] jailed cold boot ready in ${Date.now() - started} ms`);
		expect(await sh(env, "id -u")).toBe("0\n");
		expect((await env.writeFile("kept.txt", "on the jailed VM's disk", BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(log.join("")).toContain(`booting (2 vCPUs, ${memMib} MiB, jailed,`);

		const pid = (await readFile(join(stateDir, "firecracker.pid"), "utf8")).trim();
		const status = await readFile(`/proc/${pid}/status`, "utf8");
		expect(/^Uid:\s+(\d+)/m.exec(status)?.[1]).toBe(String(process.getuid?.()));
		// NSpid lists its pid in each PID namespace, the jail's last, where it is init.
		expect(/^NSpid:\s+(.+)$/m.exec(status)?.[1]?.trim().split(/\s+/).at(-1)).toBe("1");
		// Its binary is the jail's copy, which only resolves inside the chroot.
		expect((await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0")[0]).toBe("/firecracker");
		const cgroup = (await readFile(`/proc/${pid}/cgroup`, "utf8")).trim();
		expect(cgroup).toMatch(/^0::\/gbot\/gbot-[0-9a-f]{12}$/);
		const max = await readFile(join("/sys/fs/cgroup", cgroup.slice(3), "memory.max"), "utf8");
		expect(Number(max)).toBe((memMib + 256) * 2 ** 20);
		const jail = join("/srv/gbot/firecracker", cgroup.slice(cgroup.lastIndexOf("/") + 1), "root");
		await access(join(jail, "run", "firecracker.socket"));
		// The jail sees stateDir/jail and nothing else of stateDir.
		expect((await readdir(join(stateDir, "jail"))).sort()).toEqual(["disk.ext4", "vm.json", "vmlinux"]);
	}, 180_000);

	it("adopts a jailed VM that a previous process left running", async () => {
		await computer.start();
		const next = firecrackerComputer(options());
		const env = await next(target("conv-j"));
		expect(log.join("")).toContain("adopting the running microVM");
		const text = await env.readTextFile("kept.txt", BACKGROUND_CONTEXT);
		expect(text.ok && text.value).toBe("on the jailed VM's disk");
		await next.close();
	}, 180_000);

	it("saves the jailed VM in stateDir/jail and restores it once", async () => {
		const env = await computer(target("conv-j"));
		await sh(env, "setsid sleep 100000 </dev/null >/dev/null 2>&1 & echo $! > /run/gbot-test.pid");
		const bootId = await sh(env, "cat /proc/sys/kernel/random/boot_id");
		let started = Date.now();
		await computer.suspend();
		const snapshot = join(stateDir, "jail", "snapshot");
		console.log(`[measure] jailed ${memMib} MiB VM: saved in ${Date.now() - started} ms`);
		expect((await readdir(snapshot)).sort()).toEqual(["memory", "snapshot.json", "vm.state"]);

		started = Date.now();
		const again = await computer(target("conv-j"));
		console.log(`[measure] jailed VM restored and ready in ${Date.now() - started} ms`);
		expect(log.join("")).toContain("gbot-vm: restoring it from its snapshot\n");
		expect(await sh(again, "cat /proc/sys/kernel/random/boot_id")).toBe(bootId);
		expect(await sh(again, "kill -0 $(cat /run/gbot-test.pid) && echo alive")).toBe("alive\n");
		await expect(access(snapshot)).rejects.toThrow();
	}, 300_000);

	it("drops a snapshot made the other way and boots the same disk", async () => {
		await computer.suspend();
		// The same machine without the jailer, as after turning it off. (Closing the jailed one would discard its
		// snapshot.)
		const unjailed = firecrackerComputer(options(false));
		const env = await unjailed(target("conv-j"));
		expect(log.join("")).toContain("gbot-vm: deleting its snapshot, which was made under the jailer\n");
		await expect(access(join(stateDir, "jail", "snapshot"))).rejects.toThrow();
		const text = await env.readTextFile("kept.txt", BACKGROUND_CONTEXT);
		expect(text.ok && text.value).toBe("on the jailed VM's disk");
		await unjailed.close();
	}, 300_000);
});

/**
 * Boots the desktop image, when `setup.sh desktop` has built it:
 *   GBOT_FC_TEST=1 pnpm vitest run packages/computer/test/firecracker.test.ts
 */
const desktopBuilt = await access(join(firecrackerHome(), "desktop.ext4")).then(
	() => true,
	() => false,
);
describe.runIf(process.env.GBOT_FC_TEST === "1" && desktopBuilt)("firecrackerComputer on the desktop image", () => {
	let stateDir: string;
	let computer: MicrovmComputer;

	beforeAll(async () => {
		stateDir = await mkdtemp(join(tmpdir(), "gbot-fc-desktop-"));
		computer = firecrackerComputer({ stateDir, image: "desktop", memMib: 2048, idleTimeoutMs: 0, idle: "stop" });
	});
	afterAll(async () => {
		await computer?.close();
		await rm(stateDir, { recursive: true, force: true });
	});

	it("boots with the screen up, run by the agent user", async () => {
		const env = await computer(target("conv-desktop"));
		let output = "";
		const result = await env.exec(
			"for i in $(seq 1 50); do systemctl is-active --quiet gbot-display && break; sleep 0.2; done; " +
				"DISPLAY=:0 xdpyinfo | awk '/dimensions:/ {print $2}'; ps -o user= -C Xvfb; test -x /opt/chrome/chrome && echo chrome",
			{
				onOutput: (text) => {
					output += text;
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(result.ok && result.value.exitCode).toBe(0);
		expect(output).toBe("1280x800\nagent\nchrome\n");
	}, 180_000);

	it("opens Chrome and works it through its DevTools from the host", async () => {
		const env = await computer(target("conv-desktop"));
		const browser = await desktopBrowser()({ env } as never, BACKGROUND_CONTEXT);
		try {
			const opened = await browser.run({ member: "navigate", input: { url: "example.com" } }, BACKGROUND_CONTEXT);
			expect(opened.text).toBe("Navigated to https://example.com/.");
			// The VM's Chrome has a short viewport (about 650 px under its toolbars), and example.com's link is below it,
			// so read the whole page rather than what is in view.
			const links = await browser.run({ member: "read_page", input: { filter: "all" } }, BACKGROUND_CONTEXT);
			expect(links.text).toMatch(/^\s*link ".+" \[ref_\d+\]$/m);
		} finally {
			(browser as CdpBrowser).close();
		}
	}, 180_000);

	it("keeps Chrome, its tabs and the DevTools connection across a suspend", async () => {
		const desktop = desktopBrowser();
		let browser: CdpBrowser | undefined;
		// As browserUse() does, ask for the browser at each action with that call's environment. pi-durable builds an
		// environment per tool call, and one from before a suspend closed with the connection it used.
		const run = async (call: BrowserCall) => {
			const env = await computer(target("conv-desktop"));
			browser = (await desktop({ env } as never, BACKGROUND_CONTEXT)) as CdpBrowser;
			return await browser.run(call, BACKGROUND_CONTEXT);
		};
		try {
			await run({ member: "navigate", input: { url: "example.com" } });
			const page = await run({ member: "read_page", input: { filter: "all" } });
			const ref = /link ".+" \[(ref_\d+)\]/.exec(page.text ?? "")?.[1] ?? "";
			expect(ref).not.toBe("");

			console.log(`[measure] desktop VM before saving: Firecracker RSS ${await firecrackerRss(stateDir)} MiB`);
			let started = Date.now();
			await computer.suspend();
			console.log(`[measure] desktop VM: saved in ${Date.now() - started} ms; ${await memoryFile(stateDir)}`);
			expect(computer.suspended).toBe(true);
			// The next action restores the VM, and the reference handed out before the suspend still works.
			started = Date.now();
			const hovered = await run({ member: "hover", input: { target: { type: "ref", ref } } });
			console.log(
				`[measure] desktop VM: restored and first action done in ${Date.now() - started} ms; ` +
					`Firecracker RSS ${await firecrackerRss(stateDir)} MiB`,
			);
			expect(hovered.text).toContain(ref);
			const tabs = await run({ member: "list_tabs", input: {} });
			expect(tabs.state?.tabs.find((tab) => tab.active)?.url).toBe("https://example.com/");
			await run({ member: "screenshot", input: {} });
			console.log(`[measure] desktop VM after a screenshot: Firecracker RSS ${await firecrackerRss(stateDir)} MiB`);
		} finally {
			browser?.close();
		}
	}, 300_000);
});
