import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	chmod,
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
import { join, resolve } from "node:path";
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
	/** Tap device made by `setup.sh network`; default `gbot-tap0`. */
	readonly tap?: string;
	/** Host and guest ends of the tap's /30; default `172.16.0.1` and `172.16.0.2`. */
	readonly hostIp?: string;
	readonly guestIp?: string;
	/** Default 2. */
	readonly vcpus?: number;
	/** Guest memory in MiB; default 1024. */
	readonly memMib?: number;
	/** How long to wait for the guest to answer SSH; default 60 s. */
	readonly bootTimeoutMs?: number;
	readonly onLog?: (text: string) => void;
}

/** The install directory `setup.sh` uses: `GBOT_FC_HOME`, else `~/.local/share/gbot/firecracker`. */
export function firecrackerHome(): string {
	if (process.env.GBOT_FC_HOME) return resolve(process.env.GBOT_FC_HOME);
	return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "gbot", "firecracker");
}

/**
 * Why this host cannot boot the microVM right now, or `undefined` when it can: Firecracker installed, the image built,
 * `/dev/kvm` usable, and the tap device present and owned by this user. Each reason names the `setup.sh` step that
 * fixes it.
 */
export async function firecrackerHostProblem(
	options: Pick<FirecrackerVmOptions, "home" | "tap" | "image"> = {},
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
	try {
		await access("/dev/kvm", constants.R_OK | constants.W_OK);
	} catch {
		return "this user cannot open /dev/kvm read-write; run infra/firecracker/setup.sh check";
	}
	const tap = options.tap ?? "gbot-tap0";
	const owner = await readFile(`/sys/class/net/${tap}/owner`, "utf8").catch(() => "");
	if (owner.trim() !== String(process.getuid?.())) {
		return `tap device ${tap} is missing or not owned by this user; run infra/firecracker/setup.sh network`;
	}
	return undefined;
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
 * `suspend()` saves the whole machine to `stateDir/snapshot` and stops Firecracker; the next `start()` restores it and
 * deletes the snapshot, so it is used at most once. A snapshot that is incomplete, or was made by another Firecracker,
 * kernel or machine configuration, is deleted, and the machine boots from its disk instead.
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
	readonly #socket: string;
	#remote: RemotePlatform | undefined;

	constructor(options: FirecrackerVmOptions) {
		this.#options = options;
		this.name = options.name ?? "gbot-vm";
		this.#home = options.home ?? firecrackerHome();
		this.#stateDir = resolve(options.stateDir);
		// Unix socket paths are limited to about 100 bytes, so the API socket lives in the temp directory.
		const hash = createHash("sha256").update(this.#stateDir).digest("hex").slice(0, 12);
		this.#socket = join(tmpdir(), `gbot-fc-${hash}.sock`);
	}

	get #target(): SshTarget {
		const files = layout(this.#home);
		return {
			host: this.#options.guestIp ?? "172.16.0.2",
			user: "root",
			identityFile: files.key,
			knownHostsFile: files.knownHosts,
			hostKeyAlias: "gbot-vm",
		};
	}

	async start(): Promise<readonly string[]> {
		let restored = false;
		if ((await this.#pid()) !== undefined) await this.#adopt();
		else {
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
		await rm(this.#socket, { force: true });
		await rm(this.#snapshotDir, { recursive: true, force: true });
	}

	async suspend(): Promise<"suspended" | "stopped"> {
		const pid = await this.#pid();
		if (pid === undefined) {
			await this.stop();
			return "stopped";
		}
		const memMib = this.#options.memMib ?? 1024;
		const free = await statfs(this.#stateDir).then(
			(fs) => fs.bavail * fs.bsize,
			() => 0,
		);
		const needed = (memMib + 1024) * MIB;
		if (free < needed) {
			this.#log(
				`${this.name}: saving it needs ${gib(needed)} free in ${this.#stateDir}, which has ${gib(free)}; stopping it instead\n`,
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
				{ snapshot_type: "Full", snapshot_path: files.state, mem_file_path: files.memory },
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
		return join(this.#stateDir, "snapshot");
	}

	/** Restore the saved machine, if there is one that fits this machine; false means boot from the disk instead. */
	async #restore(): Promise<boolean> {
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
		const mismatch = await this.#mismatch(text);
		if (mismatch !== undefined) {
			this.#log(`${this.name}: its snapshot ${mismatch}; deleting it and booting from its disk\n`);
			await rm(dir, { recursive: true, force: true });
			return false;
		}
		const problem = await firecrackerHostProblem({ home: this.#home, tap: this.#options.tap });
		if (problem !== undefined) throw new Error(problem);
		this.#log(`${this.name}: restoring it from its snapshot\n`);
		try {
			await this.#spawn([]);
			await this.#waitForSocket();
			await firecrackerApi(
				this.#socket,
				"PUT",
				"/snapshot/load",
				{
					snapshot_path: files.state,
					mem_backend: { backend_type: "File", backend_path: files.memory },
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
			return key === "kernel"
				? "was made with another kernel"
				: `was made with ${key} ${JSON.stringify(saved[key])}, and this machine has ${JSON.stringify(value)}`;
		}
		return undefined;
	}

	/** What a snapshot must match to be restored: Firecracker, the kernel, and the machine's configuration. */
	async #fingerprint(): Promise<Omit<SnapshotRecord, "format" | "savedAt">> {
		const files = layout(this.#home);
		const version = await run(files.firecracker, ["--version"]).then(
			({ stdout }) => stdout.split("\n")[0]?.trim() ?? "",
			() => "",
		);
		const kernel = createHash("sha256")
			.update(await readFile(files.kernel))
			.digest("hex");
		return {
			firecracker: version,
			kernel,
			image: this.#options.image ?? "rootfs",
			disk: join(this.#stateDir, "disk.ext4"),
			tap: this.#options.tap ?? "gbot-tap0",
			hostIp: this.#options.hostIp ?? "172.16.0.1",
			guestIp: this.#options.guestIp ?? "172.16.0.2",
			vcpus: this.#options.vcpus ?? 2,
			memMib: this.#options.memMib ?? 1024,
		};
	}

	/** Start Firecracker in `stateDir`, in its own process group, with its console going to `console.log`. */
	async #spawn(extra: readonly string[]): Promise<void> {
		await rm(this.#socket, { force: true });
		const consoleLog = await open(join(this.#stateDir, "console.log"), "a");
		try {
			const child = spawn(layout(this.#home).firecracker, ["--api-sock", this.#socket, ...extra], {
				cwd: this.#stateDir,
				detached: true,
				stdio: ["ignore", consoleLog.fd, consoleLog.fd],
			});
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", resolveSpawn);
				child.once("error", rejectSpawn);
			});
			child.unref();
			await writeFile(join(this.#stateDir, "firecracker.pid"), `${child.pid}\n`);
		} finally {
			await consoleLog.close();
		}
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
		await rm(this.#socket, { force: true });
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
		const config = microvmConfig({
			kernel: await realpath(files.kernel),
			disk,
			tap: this.#options.tap ?? "gbot-tap0",
			hostIp: this.#options.hostIp ?? "172.16.0.1",
			guestIp: this.#options.guestIp ?? "172.16.0.2",
			vcpus: this.#options.vcpus ?? 2,
			memMib: this.#options.memMib ?? 1024,
		});
		await writeFile(join(this.#stateDir, "vm.json"), `${JSON.stringify(config, null, 2)}\n`);
		this.#log(
			`${this.name}: booting (${config["machine-config"].vcpu_count} vCPUs, ${config["machine-config"].mem_size_mib} MiB)\n`,
		);
		await this.#spawn(["--config-file", "vm.json"]);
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
		if (!Number.isInteger(pid) || pid <= 0 || !(await alive(pid))) return undefined;
		// A recycled pid would belong to some other program, in some other directory.
		const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => "");
		const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
		const stateDir = await realpath(this.#stateDir).catch(() => this.#stateDir);
		return cwd === stateDir && cmdline.includes("firecracker") ? pid : undefined;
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
const SNAPSHOT_FORMAT = 1;

/** `snapshot.json`: what the snapshot was made with, which the machine restoring it must match. */
interface SnapshotRecord {
	readonly format: number;
	/** The first line of `firecracker --version`. */
	readonly firecracker: string;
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
