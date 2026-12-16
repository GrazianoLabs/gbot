// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	chmod,
	copyFile,
	link,
	mkdir,
	open,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	stat,
	statfs,
	writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
	deployDaemon,
	detectPlatform,
	packagedDaemon,
	type RemotePlatform,
	type SshTarget,
	sshArguments,
} from "@earendil-works/pi-env";
import { type MicroVm, type MicrovmComputer, type MicrovmComputerOptions, microvmComputer } from "./microvm.ts";
import { claimTap, DEFAULT_TAP, type TapLink, tapPool } from "./tap-pool.ts";

const run = promisify(execFile);

export interface FirecrackerVmOptions {
	/**
	 * This machine's own directory: its disk, which persists across boots, its config, its console log, and its
	 * snapshot while it is suspended. A snapshot records the disk by its path, so moving the directory discards it.
	 */
	readonly stateDir: string;
	/**
	 * Where `infra/firecracker/setup.sh install` put Firecracker, the kernel, the base image and the SSH key. Default:
	 * `GBOT_FC_HOME`, else `~/.local/share/gbot/firecracker`.
	 */
	readonly home?: string;
	/**
	 * The image a new disk is copied from: a name, meaning `<home>/<name>.ext4`, or a path to an ext4 file. Default
	 * `rootfs`, the tools image (or the base image before `setup.sh tools`). `desktop` is the image that
	 * `setup.sh desktop` builds, with a screen, Chrome and an `agent` user; give it `memMib: 2048`. A machine whose disk
	 * already exists keeps it, and refuses to start if the disk was copied from another image.
	 */
	readonly image?: string;
	/** Default `gbot-vm`. */
	readonly name?: string;
	/**
	 * Tap device made by `setup.sh network`. Default: the machine takes a free one from the devices that `setup.sh
	 * network` listed in `<home>/taps` and keeps it, and so its guest address, until its `stateDir` is deleted.
	 */
	readonly tap?: string;
	/** With `tap`: the host and guest ends of its /30; default `172.16.0.1` and `172.16.0.2`. */
	readonly hostIp?: string;
	readonly guestIp?: string;
	/** Default 2. */
	readonly vcpus?: number;
	/** Guest memory in MiB; default 1024. */
	readonly memMib?: number;
	/** How long to wait for the guest to answer SSH; default 60 s. */
	readonly bootTimeoutMs?: number;
	/**
	 * Run Firecracker under its jailer, through the `gbot-jail` helper that `infra/firecracker/setup.sh jailer`
	 * installs. Firecracker then runs as this user in a chroot that holds only `stateDir/jail`, in new mount and PID
	 * namespaces, with its memory capped at `memMib` plus 512 MiB. Default false. A snapshot made one way is not
	 * restored the other way.
	 */
	readonly jailer?: boolean;
	readonly onLog?: (text: string) => void;
}

/** What `infra/firecracker/setup.sh jailer` installs. */
const JAIL = {
	/** The only command its user may run as root, with `sudo -n`. */
	helper: "/usr/local/sbin/gbot-jail",
	/** The Firecracker that runs jailed, a root-owned copy of `<home>/bin/firecracker`. */
	firecracker: "/usr/local/lib/gbot-jail/firecracker",
	/** One jail per machine: `<jails>/<id>/root`. */
	jails: "/srv/gbot/firecracker",
	/** Where the jailed Firecracker sees `stateDir/jail`. */
	vm: "/vm",
} as const;

/** The install directory `setup.sh` uses: `GBOT_FC_HOME`, else `~/.local/share/gbot/firecracker`. */
export function firecrackerHome(): string {
	if (process.env.GBOT_FC_HOME) return resolve(process.env.GBOT_FC_HOME);
	return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "gbot", "firecracker");
}

/**
 * Why this host cannot boot the microVM right now, or `undefined` when it can: Firecracker installed, the image built,
 * `/dev/kvm` usable, and the tap device (with no `tap`, at least one of `setup.sh network`'s) present and owned by
 * this user. With `jailer`, also that sudo runs `gbot-jail`
 * without a password and that it jails the same Firecracker as `home`. Each reason names the `setup.sh` step that
 * fixes it.
 */
export async function firecrackerHostProblem(
	options: Pick<FirecrackerVmOptions, "home" | "tap" | "image" | "jailer"> = {},
): Promise<string | undefined> {
	if (process.platform !== "linux" || process.arch !== "x64") {
		return `Firecracker needs Linux on x86_64; this is ${process.platform} on ${process.arch}`;
	}
	const home = options.home ?? firecrackerHome();
	const files = layout(home);
	for (const path of [files.kernel, imagePath(home, "rootfs"), files.key, files.knownHosts]) {
		if (!(await readable(path))) {
			return `Firecracker is not installed in ${home} (no ${path}); run infra/firecracker/setup.sh install`;
		}
	}
	const image = options.image ?? "rootfs";
	const path = imagePath(home, image);
	if (!(await readable(path))) {
		return image === "desktop"
			? `the desktop image is not built in ${home} (no ${path}); run infra/firecracker/setup.sh desktop`
			: `the image ${path} does not exist`;
	}
	try {
		await access(files.firecracker, constants.X_OK);
	} catch {
		return `Firecracker is not installed in ${home}; run infra/firecracker/setup.sh install`;
	}
	if (options.jailer) {
		const problem = await jailerProblem(files.firecracker);
		if (problem !== undefined) return problem;
	} else {
		// A jailed Firecracker opens a /dev/kvm of its own in the jail.
		try {
			await access("/dev/kvm", constants.R_OK | constants.W_OK);
		} catch {
			return "this user cannot open /dev/kvm read-write; run infra/firecracker/setup.sh check";
		}
	}
	if (options.tap === undefined) {
		if ((await tapPool(home)).length === 0) {
			return "no tap device is owned by this user; run infra/firecracker/setup.sh network";
		}
		return undefined;
	}
	const owner = await readFile(`/sys/class/net/${options.tap}/owner`, "utf8").catch(() => "");
	if (owner.trim() !== String(process.getuid?.())) {
		return `tap device ${options.tap} is missing or not owned by this user; run infra/firecracker/setup.sh network`;
	}
	return undefined;
}

/** Why `gbot-jail` cannot start this Firecracker, or `undefined` when it can. */
async function jailerProblem(firecracker: string): Promise<string | undefined> {
	try {
		await access(JAIL.helper, constants.X_OK);
	} catch {
		return `the jailer is not set up (no ${JAIL.helper}); run infra/firecracker/setup.sh jailer`;
	}
	let jailed: string;
	try {
		jailed = firstLine((await run("sudo", ["-n", JAIL.helper, "check"], { timeout: 10_000 })).stdout);
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr?.trim();
		return `sudo -n ${JAIL.helper} check failed (${stderr || message(error)}); run infra/firecracker/setup.sh jailer`;
	}
	const own = await firecrackerVersion(firecracker);
	if (jailed !== own) {
		return `the jailer runs ${jailed}, but ${firecracker} is ${own}; run infra/firecracker/setup.sh jailer again`;
	}
	return undefined;
}

/** The first line of `firecracker --version`, or "" when it does not run. */
async function firecrackerVersion(path: string): Promise<string> {
	return await run(path, ["--version"]).then(
		({ stdout }) => firstLine(stdout),
		() => "",
	);
}

function firstLine(text: string): string {
	return text.split("\n")[0]?.trim() ?? "";
}

export interface MicrovmConfigOptions {
	readonly kernel: string;
	readonly disk: string;
	readonly tap: string;
	readonly hostIp: string;
	readonly guestIp: string;
	readonly vcpus: number;
	readonly memMib: number;
}

/**
 * Firecracker's `--config-file` JSON for the agent's microVM. The guest takes its address and gateway from the kernel's
 * `ip=` argument, and its MAC encodes the same address for the image's own network service.
 */
export function microvmConfig(options: MicrovmConfigOptions) {
	return {
		"boot-source": {
			kernel_image_path: options.kernel,
			boot_args: `console=ttyS0 reboot=k panic=1 ip=${options.guestIp}::${options.hostIp}:255.255.255.252::eth0:off`,
		},
		drives: [{ drive_id: "rootfs", path_on_host: options.disk, is_root_device: true, is_read_only: false }],
		"network-interfaces": [{ iface_id: "eth0", guest_mac: guestMac(options.guestIp), host_dev_name: options.tap }],
		"machine-config": { vcpu_count: options.vcpus, mem_size_mib: options.memMib },
	};
}

/** `06:00` followed by the four bytes of the guest's IPv4 address, which the image's fcnet service reads. */
export function guestMac(ip: string): string {
	const bytes = ip.split(".").map(Number);
	if (bytes.length !== 4 || bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) {
		throw new Error(`not an IPv4 address: ${ip}`);
	}
	return ["06", "00", ...bytes.map((b) => b.toString(16).padStart(2, "0"))].join(":");
}

/**
 * The agent's microVM: Firecracker as installed by `infra/firecracker/setup.sh`, on a disk of its own in `stateDir`
 * that is copied from its image at first boot and kept afterwards. Firecracker runs in its own process group, so a
 * gbot process that dies leaves the VM running, and the next `start()` adopts it instead of booting again.
 *
 * `suspend()` saves the whole machine to `stateDir/snapshot` (`stateDir/jail/snapshot` under the jailer) and stops
 * Firecracker; the next `start()` restores it and deletes the snapshot, so it is used at most once. A snapshot that is
 * incomplete, or was made by another Firecracker, kernel or machine configuration, is deleted, and the machine boots
 * from its disk instead.
 *
 * With `jailer`, Firecracker sees only `stateDir/jail`, as `/vm`: a hard link to the disk, a copy of the kernel, its
 * config and its snapshot. Its pid file and console log stay outside, in `stateDir`.
 */
export function firecrackerVm(options: FirecrackerVmOptions): MicroVm {
	return new FirecrackerVm(options);
}

/**
 * `microvmComputer(firecrackerVm(options), options)`: the agent's computer on Firecracker. When idle it is saved,
 * memory included, unless `idle: "stop"`.
 */
export function firecrackerComputer(options: FirecrackerVmOptions & MicrovmComputerOptions): MicrovmComputer {
	return microvmComputer(firecrackerVm(options), options);
}

class FirecrackerVm implements MicroVm {
	readonly name: string;
	readonly workspace = "/root/conversations";
	readonly #options: FirecrackerVmOptions;
	readonly #home: string;
	readonly #stateDir: string;
	readonly #jailed: boolean;
	/** The jailer's ID for this machine, which names its jail and its cgroup. */
	readonly #jailId: string;
	/** The directory that holds what Firecracker opens: `stateDir`, or `stateDir/jail` under the jailer. */
	readonly #vmDir: string;
	readonly #socket: string;
	#remote: RemotePlatform | undefined;
	/** This machine's tap device and addresses, once `start()` has picked them. */
	#link: TapLink | undefined;

	constructor(options: FirecrackerVmOptions) {
		this.#options = options;
		this.name = options.name ?? "gbot-vm";
		this.#home = options.home ?? firecrackerHome();
		this.#stateDir = resolve(options.stateDir);
		this.#jailed = options.jailer ?? false;
		const hash = createHash("sha256").update(this.#stateDir).digest("hex").slice(0, 12);
		this.#jailId = `gbot-${hash}`;
		this.#vmDir = this.#jailed ? join(this.#stateDir, "jail") : this.#stateDir;
		// Unix socket paths are limited to about 100 bytes, so the API socket lives in the temp directory, or in the jail.
		this.#socket = this.#jailed
			? join(JAIL.jails, this.#jailId, "root", "run", "firecracker.socket")
			: join(tmpdir(), `gbot-fc-${hash}.sock`);
	}

	/** A path in `#vmDir` as Firecracker sees it. */
	#fcPath(path: string): string {
		return this.#jailed ? join(JAIL.vm, relative(this.#vmDir, path)) : path;
	}

	/** The guest's address, which the host reaches it at; known once the machine has started. */
	get address(): string | undefined {
		return this.#link?.guestIp;
	}

	/**
	 * This machine's tap device: `tap` when given, else the one it holds from the pool, else a free one, `prefer` first.
	 */
	async #network(prefer?: string): Promise<TapLink> {
		if (this.#link !== undefined) return this.#link;
		const { tap, hostIp, guestIp } = this.#options;
		this.#link =
			tap !== undefined
				? { tap, hostIp: hostIp ?? DEFAULT_TAP.hostIp, guestIp: guestIp ?? DEFAULT_TAP.guestIp }
				: await claimTap(this.#home, this.#stateDir, await tapPool(this.#home), prefer);
		return this.#link;
	}

	get #target(): SshTarget {
		const files = layout(this.#home);
		if (this.#link === undefined) throw new Error(`${this.name} has no network yet`);
		return {
			host: this.#link.guestIp,
			user: "root",
			identityFile: files.key,
			knownHostsFile: files.knownHosts,
			hostKeyAlias: "gbot-vm",
			// No ssh_config: Debian's sends LANG and LC_* after pi-env's `SendEnv=-*` clears them, and a locale the
			// guest lacks makes its bash print a warning into every command's output.
			configFile: "/dev/null",
		};
	}

	async start(): Promise<readonly string[]> {
		let restored = false;
		if ((await this.#pid()) !== undefined) {
			await this.#network();
			await this.#adopt();
		} else {
			restored = await this.#restore();
			if (!restored) await this.#boot();
		}
		try {
			await this.#waitForSsh();
		} catch (error) {
			if (!restored) throw error;
			this.#log(`${this.name}: no answer after the restore (${message(error)}); booting from its disk\n`);
			await this.#kill();
			restored = false;
			await this.#boot();
			await this.#waitForSsh();
		}
		// The guest's wall clock resumes from the moment it was saved.
		if (restored) {
			await this.#ssh(`date -u -s @${Math.floor(Date.now() / 1000)} >/dev/null`, 10_000).catch((error: unknown) =>
				this.#log(`${this.name}: could not set the guest's clock: ${message(error)}\n`),
			);
		}
		const target = this.#target;
		this.#remote ??= await detectPlatform(target);
		const daemon = await deployDaemon(target, this.#remote, packagedDaemon(this.#remote));
		return ["ssh", ...sshArguments(target), quotePosix(daemon)];
	}

	/**
	 * Make the account if it is missing, with a home of its own, and run the daemon as it. The daemon is copied where
	 * every account can run it, and `/srv/shared` is a directory all accounts may write.
	 */
	accountCommand(command: readonly string[], account: string): readonly string[] {
		const daemon = command.at(-1) as string;
		const shared = "/usr/local/lib/gbot";
		const copy = `${shared}/$(basename ${daemon})`;
		const script = [
			`id -u ${account} >/dev/null 2>&1 || useradd -m -s /bin/bash ${account} >/dev/null 2>&1`,
			// Some images make homes others may read; this one is the account's alone, as root's is.
			`chmod 700 /home/${account} /root`,
			"mkdir -p -m 1777 /srv/shared",
			`mkdir -p ${shared}`,
			`{ [ -x "${copy}" ] || install -m 755 ${daemon} "${copy}"; }`,
			`exec runuser -u ${account} -- "${copy}"`,
		].join("; ");
		return [...command.slice(0, -1), script];
	}

	/** The script, over the same SSH connection the daemon uses, in root's login shell. */
	shellCommand(command: readonly string[], script: string): readonly string[] {
		return [...command.slice(0, -1), script];
	}

	accountWorkspace(account: string): string {
		return `/home/${account}/conversations`;
	}

	async stop(): Promise<void> {
		const pid = await this.#pid();
		if (pid !== undefined) {
			// Ctrl-Alt-Del makes the guest reboot, and with `reboot=k` Firecracker exits instead.
			await putAction(this.#socket, "SendCtrlAltDel").catch(() => {});
			if (!(await exited(pid, 15_000))) {
				this.#log(`${this.name}: no clean shutdown in 15 s; killing Firecracker\n`);
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// It exited meanwhile.
				}
				await exited(pid, 5_000);
			}
		}
		await rm(join(this.#stateDir, "firecracker.pid"), { force: true });
		await this.#removeSocket();
		await this.#cleanupJail();
		await rm(this.#snapshotDir, { recursive: true, force: true });
		await rm(this.#otherSnapshotDir, { recursive: true, force: true });
	}

	async suspend(): Promise<"suspended" | "stopped"> {
		const pid = await this.#pid();
		if (pid === undefined) {
			await this.stop();
			return "stopped";
		}
		const memMib = this.#options.memMib ?? 1024;
		const free = await statfs(this.#vmDir).then(
			(fs) => fs.bavail * fs.bsize,
			() => 0,
		);
		const needed = (memMib + 1024) * MIB;
		if (free < needed) {
			this.#log(
				`${this.name}: saving it needs ${gib(needed)} free in ${this.#vmDir}, which has ${gib(free)}; stopping it instead\n`,
			);
			await this.stop();
			return "stopped";
		}
		const dir = this.#snapshotDir;
		try {
			const record: SnapshotRecord = {
				format: SNAPSHOT_FORMAT,
				...(await this.#fingerprint()),
				savedAt: new Date().toISOString(),
			};
			// The guest's writes reach its disk first, so the disk is sound even if the snapshot is never used.
			await this.#ssh("sync", 60_000);
			await rm(dir, { recursive: true, force: true });
			await mkdir(dir, { mode: 0o700 });
			await firecrackerApi(this.#socket, "PATCH", "/vm", { state: "Paused" });
			const files = snapshotFiles(dir);
			await firecrackerApi(
				this.#socket,
				"PUT",
				"/snapshot/create",
				{
					snapshot_type: "Full",
					snapshot_path: this.#fcPath(files.state),
					mem_file_path: this.#fcPath(files.memory),
				},
				10 * 60_000,
			);
			// The memory file holds everything in the guest's RAM, such as its browser's cookies.
			await chmod(files.state, 0o600);
			await chmod(files.memory, 0o600);
			// Firecracker writes the memory file through the page cache. Flush it and drop it from the cache, so the host
			// doesn't hold up to memMib of cache, at the cost of other programs' memory, for a file read only at the
			// next restore. GNU dd's documented way to drop a whole file from the cache.
			await run("dd", ["if=/dev/null", `of=${files.memory}`, "oflag=nocache", "conv=notrunc,fdatasync", "count=0"], {
				timeout: 5 * 60_000,
			}).catch((error: unknown) =>
				this.#log(`${this.name}: could not drop the snapshot from the page cache: ${message(error)}\n`),
			);
			// Written last: a snapshot without it is incomplete and never restored.
			await writeFile(files.record, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
		} catch (error) {
			this.#log(`${this.name}: could not save it (${message(error)}); stopping it instead\n`);
			await rm(dir, { recursive: true, force: true });
			await firecrackerApi(this.#socket, "PATCH", "/vm", { state: "Resumed" }).catch(() => {});
			await this.stop();
			return "stopped";
		}
		// Everything Firecracker held is in the snapshot now, and the disk is flushed.
		await this.#kill();
		return "suspended";
	}

	/** Take over a machine that a gbot process which has since exited left running. */
	async #adopt(): Promise<void> {
		this.#log(`${this.name}: adopting the running microVM\n`);
		if (!(await exists(this.#snapshotDir))) return;
		// That process died while saving the machine, which may be paused. The running machine is what counts now, so
		// its snapshot must never be restored.
		await rm(this.#snapshotDir, { recursive: true, force: true });
		await firecrackerApi(this.#socket, "PATCH", "/vm", { state: "Resumed" }).catch(() => {});
	}

	get #snapshotDir(): string {
		return join(this.#vmDir, "snapshot");
	}

	/** Where the snapshot would be if this machine ran with the jailer set the other way. */
	get #otherSnapshotDir(): string {
		return this.#jailed ? join(this.#stateDir, "snapshot") : join(this.#stateDir, "jail", "snapshot");
	}

	/** Restore the saved machine, if there is one that fits this machine; false means boot from the disk instead. */
	async #restore(): Promise<boolean> {
		if (await exists(this.#otherSnapshotDir)) {
			const made = this.#jailed ? "without the jailer" : "under the jailer";
			this.#log(`${this.name}: deleting its snapshot, which was made ${made}\n`);
			await rm(this.#otherSnapshotDir, { recursive: true, force: true });
		}
		const dir = this.#snapshotDir;
		const files = snapshotFiles(dir);
		const text = await readFile(files.record, "utf8").catch(() => undefined);
		if (text === undefined) {
			if (await exists(dir)) {
				this.#log(`${this.name}: deleting an incomplete snapshot; booting from its disk\n`);
				await rm(dir, { recursive: true, force: true });
			}
			return false;
		}
		let savedTap: string | undefined;
		try {
			savedTap = (JSON.parse(text) as { tap?: string }).tap;
		} catch {
			// #mismatch says so.
		}
		// A restored guest keeps the address it was saved with, so it needs the same device.
		await this.#network(savedTap);
		const mismatch = await this.#mismatch(text);
		if (mismatch !== undefined) {
			this.#log(`${this.name}: its snapshot ${mismatch}; deleting it and booting from its disk\n`);
			await rm(dir, { recursive: true, force: true });
			return false;
		}
		const problem = await firecrackerHostProblem({ home: this.#home, tap: this.#options.tap, jailer: this.#jailed });
		if (problem !== undefined) throw new Error(problem);
		this.#log(`${this.name}: restoring it from its snapshot\n`);
		try {
			// The snapshot names the disk by the path Firecracker opened it at.
			if (this.#jailed) await this.#prepareJail();
			await this.#spawn("restore");
			await this.#waitForSocket();
			await firecrackerApi(
				this.#socket,
				"PUT",
				"/snapshot/load",
				{
					snapshot_path: this.#fcPath(files.state),
					mem_backend: { backend_type: "File", backend_path: this.#fcPath(files.memory) },
					resume_vm: true,
				},
				2 * 60_000,
			);
		} catch (error) {
			this.#log(`${this.name}: could not restore it (${message(error)}); booting from its disk\n`);
			await this.#kill();
			await rm(dir, { recursive: true, force: true });
			return false;
		}
		// At most once: from now on the guest changes its disk, so this memory must never run again. Firecracker maps
		// the memory file, so it stays readable until Firecracker exits.
		await rm(dir, { recursive: true, force: true });
		return true;
	}

	/** Why a snapshot with this record does not fit this machine, or `undefined` when it does. */
	async #mismatch(text: string): Promise<string | undefined> {
		let saved: Record<string, unknown>;
		try {
			saved = JSON.parse(text) as Record<string, unknown>;
		} catch {
			return "is unreadable";
		}
		const now: Omit<SnapshotRecord, "savedAt"> = { format: SNAPSHOT_FORMAT, ...(await this.#fingerprint()) };
		for (const [key, value] of Object.entries(now)) {
			if (saved[key] === value) continue;
			if (key === "kernel") return "was made with another kernel";
			if (key === "jailer") return saved[key] ? "was made under the jailer" : "was made without the jailer";
			return `was made with ${key} ${JSON.stringify(saved[key])}, and this machine has ${JSON.stringify(value)}`;
		}
		return undefined;
	}

	/** What a snapshot must match to be restored: Firecracker, the kernel, and the machine's configuration. */
	async #fingerprint(): Promise<Omit<SnapshotRecord, "format" | "savedAt">> {
		const files = layout(this.#home);
		const version = await firecrackerVersion(this.#jailed ? JAIL.firecracker : files.firecracker);
		const kernel = createHash("sha256")
			.update(await readFile(files.kernel))
			.digest("hex");
		return {
			firecracker: version,
			jailer: this.#jailed,
			kernel,
			image: this.#options.image ?? "rootfs",
			disk: join(this.#stateDir, "disk.ext4"),
			...(await this.#network()),
			vcpus: this.#options.vcpus ?? 2,
			memMib: this.#options.memMib ?? 1024,
		};
	}

	/**
	 * Start Firecracker in its own process group, with its console going to `console.log`: booting from `vm.json`, or
	 * waiting for a snapshot to load. Under the jailer, through `sudo -n gbot-jail`.
	 */
	async #spawn(mode: "boot" | "restore"): Promise<void> {
		await this.#removeSocket();
		const consoleLog = await open(join(this.#stateDir, "console.log"), "a");
		let child: ChildProcess;
		try {
			const [command, args] = this.#jailed
				? [
						"sudo",
						["-n", JAIL.helper, "start", this.#jailId, this.#vmDir, String(this.#options.memMib ?? 1024), mode],
					]
				: [
						layout(this.#home).firecracker,
						["--api-sock", this.#socket, ...(mode === "boot" ? ["--config-file", "vm.json"] : [])],
					];
			child = spawn(command, args, {
				cwd: this.#stateDir,
				detached: true,
				stdio: ["ignore", consoleLog.fd, consoleLog.fd],
			});
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", resolveSpawn);
				child.once("error", rejectSpawn);
			});
			child.unref();
		} finally {
			await consoleLog.close();
		}
		const pid = this.#jailed ? await this.#jailedPid(child) : child.pid;
		await writeFile(join(this.#stateDir, "firecracker.pid"), `${pid}\n`);
	}

	/**
	 * The jailer starts Firecracker in a new PID namespace, writes its pid into the jail and exits. gbot-jail fails
	 * before that when sudo or the jail is not set up, and its reason is in `console.log`.
	 */
	async #jailedPid(child: ChildProcess): Promise<number> {
		let code: number | null | undefined;
		child.once("exit", (exitCode) => {
			code = exitCode ?? -1;
		});
		const pidFile = join(JAIL.jails, this.#jailId, "root", "firecracker.pid");
		const deadline = Date.now() + 10_000;
		for (;;) {
			// Read before checking the exit, so a jailer that wrote the pid and exited is not taken for a failure.
			const pid = Number.parseInt(await readFile(pidFile, "utf8").catch(() => ""), 10);
			const exited = code;
			if (await this.#isFirecracker(pid)) return pid;
			if (exited !== undefined && exited !== 0) {
				throw new Error(`gbot-jail could not start ${this.name}:\n${await this.#consoleTail()}`);
			}
			if (exited === 0) throw new Error(`Firecracker exited:\n${await this.#consoleTail()}`);
			if (Date.now() > deadline) throw new Error("the jailer did not start Firecracker within 10 s");
			await new Promise((wake) => setTimeout(wake, 50));
		}
	}

	/** Remove a stale API socket. In a jail that root never handed over, it is not ours to remove, and not in the way. */
	async #removeSocket(): Promise<void> {
		await rm(this.#socket, { force: true }).catch(() => {});
	}

	/**
	 * Fill `stateDir/jail`: a hard link to the disk, so the jail sees the same file, and a copy of the kernel, so a
	 * jailed Firecracker cannot change the kernel other machines boot.
	 */
	async #prepareJail(): Promise<void> {
		await mkdir(this.#vmDir, { recursive: true, mode: 0o700 });
		const disk = join(this.#vmDir, "disk.ext4");
		await rm(disk, { force: true });
		await link(join(this.#stateDir, "disk.ext4"), disk);
		const kernel = join(this.#vmDir, "vmlinux");
		await copyFile(await realpath(layout(this.#home).kernel), `${kernel}.part`, constants.COPYFILE_FICLONE);
		await rename(`${kernel}.part`, kernel);
	}

	async #waitForSocket(): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (!(await exists(this.#socket))) {
			if ((await this.#pid()) === undefined) throw new Error(`Firecracker exited:\n${await this.#consoleTail()}`);
			if (Date.now() > deadline) throw new Error("Firecracker's API socket did not appear within 5 s");
			await new Promise((wake) => setTimeout(wake, 50));
		}
	}

	/** Kill Firecracker at once, for a machine that was saved or whose disk is flushed. */
	async #kill(): Promise<void> {
		const pid = await this.#pid();
		if (pid !== undefined) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// It exited meanwhile.
			}
			await exited(pid, 5_000);
		}
		await rm(join(this.#stateDir, "firecracker.pid"), { force: true });
		await this.#removeSocket();
		await this.#cleanupJail();
	}

	/**
	 * Remove the jail and the cgroup of a jailed machine whose Firecracker has exited. A `gbot-jail` from before
	 * `cleanup` existed refuses; `setup.sh jailer` installs the current one.
	 */
	async #cleanupJail(): Promise<void> {
		if (!this.#jailed) return;
		try {
			await run("sudo", ["-n", JAIL.helper, "cleanup", this.#jailId], { timeout: 30_000 });
		} catch (error) {
			const stderr = (error as { stderr?: string }).stderr?.trim();
			this.#log(`${this.name}: could not remove its jail: ${stderr || message(error)}\n`);
		}
	}

	async #ssh(command: string, timeoutMs: number): Promise<void> {
		await run("ssh", ["-o", "ConnectTimeout=5", ...sshArguments(this.#target), command], { timeout: timeoutMs });
	}

	async #boot(): Promise<void> {
		const image = this.#options.image ?? "rootfs";
		const disk = join(this.#stateDir, "disk.ext4");
		// Which image the disk was copied from. Disks made before gbot recorded it have no record and are not checked.
		const source = join(this.#stateDir, "disk.image");
		const hasDisk = await readable(disk);
		if (hasDisk) {
			const madeFrom = (await readFile(source, "utf8").catch(() => "")).trim();
			if (madeFrom !== "" && madeFrom !== image) {
				throw new Error(
					`${disk} was copied from the ${madeFrom} image, but ${this.name} asks for ${image}. Delete the disk ` +
						`to start over from ${image}, losing its files, or set image: "${madeFrom}".`,
				);
			}
		}
		// An existing disk needs no image.
		const problem = await firecrackerHostProblem({
			home: this.#home,
			tap: this.#options.tap,
			image: hasDisk ? undefined : image,
			jailer: this.#jailed,
		});
		if (problem !== undefined) throw new Error(problem);
		const files = layout(this.#home);
		await mkdir(this.#stateDir, { recursive: true });
		if (!hasDisk) {
			const from = await realpath(imagePath(this.#home, image));
			this.#log(`${this.name}: creating its disk from ${from}\n`);
			// A sparse copy: the 4 GiB tools image holds about 1.3 GB of data.
			await run("cp", ["--sparse=always", from, `${disk}.part`]);
			await rename(`${disk}.part`, disk);
			await writeFile(source, `${image}\n`);
		}
		if (this.#jailed) await this.#prepareJail();
		const link = await this.#network();
		const config = microvmConfig({
			kernel: this.#jailed ? this.#fcPath(join(this.#vmDir, "vmlinux")) : await realpath(files.kernel),
			disk: this.#fcPath(join(this.#vmDir, "disk.ext4")),
			...link,
			vcpus: this.#options.vcpus ?? 2,
			memMib: this.#options.memMib ?? 1024,
		});
		await writeFile(join(this.#vmDir, "vm.json"), `${JSON.stringify(config, null, 2)}\n`);
		const jailed = this.#jailed ? ", jailed" : "";
		this.#log(
			`${this.name}: booting (${config["machine-config"].vcpu_count} vCPUs, ${config["machine-config"].mem_size_mib} MiB${jailed}, ` +
				`${link.tap}, guest ${link.guestIp})\n`,
		);
		await this.#spawn("boot");
	}

	async #waitForSsh(): Promise<void> {
		const deadline = Date.now() + (this.#options.bootTimeoutMs ?? 60_000);
		const args = ["-o", "ConnectTimeout=2", ...sshArguments(this.#target), "true"];
		for (;;) {
			if ((await this.#pid()) === undefined) {
				throw new Error(`Firecracker exited while booting ${this.name}:\n${await this.#consoleTail()}`);
			}
			try {
				await run("ssh", args, { timeout: 5_000 });
				return;
			} catch {
				if (Date.now() > deadline) {
					throw new Error(`${this.name} did not answer SSH in time:\n${await this.#consoleTail()}`);
				}
				await new Promise((wake) => setTimeout(wake, 250));
			}
		}
	}

	/** The pid of this machine's live Firecracker process, if there is one. */
	async #pid(): Promise<number | undefined> {
		const text = await readFile(join(this.#stateDir, "firecracker.pid"), "utf8").catch(() => "");
		const pid = Number.parseInt(text, 10);
		return (await this.#isFirecracker(pid)) ? pid : undefined;
	}

	/**
	 * Whether `pid` is this machine's Firecracker, alive. A recycled pid would belong to some other program: one in some
	 * other directory or, under the jailer, one without this machine's jail ID.
	 */
	async #isFirecracker(pid: number): Promise<boolean> {
		if (!Number.isInteger(pid) || pid <= 0 || !(await alive(pid))) return false;
		const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
		if (this.#jailed) {
			const args = cmdline.split("\0");
			return args[0] === "/firecracker" && args[args.indexOf("--id") + 1] === this.#jailId;
		}
		const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => "");
		const stateDir = await realpath(this.#stateDir).catch(() => this.#stateDir);
		return cwd === stateDir && cmdline.includes("firecracker");
	}

	async #consoleTail(): Promise<string> {
		const text = await readFile(join(this.#stateDir, "console.log"), "utf8").catch(() => "");
		return text.split("\n").slice(-20).join("\n");
	}

	#log(text: string): void {
		this.#options.onLog?.(text);
	}
}

const MIB = 1024 * 1024;
// 2: records whether the machine ran under the jailer.
const SNAPSHOT_FORMAT = 2;

/** `snapshot.json`: what the snapshot was made with, which the machine restoring it must match. */
interface SnapshotRecord {
	readonly format: number;
	/** The first line of `firecracker --version`. */
	readonly firecracker: string;
	/** Whether Firecracker ran under the jailer, which changes the paths it saved. */
	readonly jailer: boolean;
	/** SHA-256 of the guest kernel. */
	readonly kernel: string;
	readonly image: string;
	readonly disk: string;
	readonly tap: string;
	readonly hostIp: string;
	readonly guestIp: string;
	readonly vcpus: number;
	readonly memMib: number;
	readonly savedAt: string;
}

function snapshotFiles(dir: string) {
	return { state: join(dir, "vm.state"), memory: join(dir, "memory"), record: join(dir, "snapshot.json") };
}

function gib(bytes: number): string {
	return `${(bytes / 1024 / MIB).toFixed(1)} GiB`;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function layout(home: string) {
	return {
		firecracker: join(home, "bin", "firecracker"),
		kernel: join(home, "vmlinux"),
		key: join(home, "keys", "id_ed25519"),
		knownHosts: join(home, "keys", "known_hosts"),
	};
}

/** `<home>/<name>.ext4` for an image name such as `rootfs` or `desktop`; any other value is a path. */
function imagePath(home: string, image: string): string {
	return /^[a-z0-9][a-z0-9-]*$/.test(image) ? join(home, `${image}.ext4`) : resolve(image);
}

async function exists(path: string): Promise<boolean> {
	return await stat(path).then(
		() => true,
		() => false,
	);
}

async function readable(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

/** Running and not a zombie. */
async function alive(pid: number): Promise<boolean> {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	const status = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
	return status !== "" && status.slice(status.lastIndexOf(")") + 2, status.lastIndexOf(")") + 3) !== "Z";
}

async function exited(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (await alive(pid)) {
		if (Date.now() > deadline) return false;
		await new Promise((wake) => setTimeout(wake, 100));
	}
	return true;
}

function putAction(socketPath: string, action: string): Promise<void> {
	return firecrackerApi(socketPath, "PUT", "/actions", { action_type: action });
}

/** One call to Firecracker's API; a failure carries Firecracker's `fault_message`. */
function firecrackerApi(socketPath: string, method: string, path: string, payload: object, timeoutMs = 5_000) {
	const body = JSON.stringify(payload);
	return new Promise<void>((resolveRequest, rejectRequest) => {
		const req = request(
			{
				socketPath,
				path,
				method,
				headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
				timeout: timeoutMs,
			},
			(res) => {
				let text = "";
				res.on("data", (chunk: Buffer) => {
					text += chunk.toString();
				});
				res.on("end", () => {
					if (res.statusCode !== undefined && res.statusCode < 300) return resolveRequest();
					let fault = text.trim();
					try {
						fault = (JSON.parse(text) as { fault_message?: string }).fault_message ?? fault;
					} catch {
						// Not JSON: keep the text.
					}
					rejectRequest(new Error(`${method} ${path}: Firecracker answered ${res.statusCode}: ${fault}`));
				});
			},
		);
		req.on("timeout", () => req.destroy(new Error(`${method} ${path}: Firecracker did not answer in time`)));
		req.on("error", rejectRequest);
		req.end(body);
	});
}

function quotePosix(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}
