import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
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
		computer = firecrackerComputer({ stateDir, image: "desktop", memMib: 2048, idleTimeoutMs: 0 });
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
});
