import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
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
	/** This machine's own directory: its disk, which persists across boots, its config and its console log. */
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
 */
export function firecrackerVm(options: FirecrackerVmOptions): MicroVm {
	return new FirecrackerVm(options);
}

/** `microvmComputer(firecrackerVm(options), options)`: the agent's computer on Firecracker. */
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
		if ((await this.#pid()) === undefined) await this.#boot();
		else this.#log(`${this.name}: adopting the running microVM\n`);
		await this.#waitForSsh();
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
		await rm(this.#socket, { force: true });

		this.#log(
			`${this.name}: booting (${config["machine-config"].vcpu_count} vCPUs, ${config["machine-config"].mem_size_mib} MiB)\n`,
		);
		const consoleLog = await open(join(this.#stateDir, "console.log"), "a");
		try {
			const child = spawn(files.firecracker, ["--api-sock", this.#socket, "--config-file", "vm.json"], {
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
	const body = JSON.stringify({ action_type: action });
	return new Promise((resolveRequest, rejectRequest) => {
		const req = request(
			{
				socketPath,
				path: "/actions",
				method: "PUT",
				headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
				timeout: 5_000,
			},
			(res) => {
				res.resume();
				res.on("end", () =>
					res.statusCode !== undefined && res.statusCode < 300
						? resolveRequest()
						: rejectRequest(new Error(`Firecracker API answered ${res.statusCode}`)),
				);
			},
		);
		req.on("timeout", () => req.destroy(new Error("Firecracker API timed out")));
		req.on("error", rejectRequest);
		req.end(body);
	});
}

function quotePosix(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}
