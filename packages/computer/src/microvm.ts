import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { EnvTarget } from "@earendil-works/pi-durable";
import { Connection, type ConnectionOptions, RemoteExecutionEnv, type RequestOptions } from "@earendil-works/pi-env";
import { NOOP_TELEMETRY_CONTEXT, type TelemetryContext } from "@earendil-works/pi-telemetry";

/**
 * A machine the agent's tools run on, reached through pi-env's daemon. `firecrackerVm()` is the real one; `testVm()`
 * stands in for it where there is no KVM.
 */
export interface MicroVm {
	/** Names the machine in logs and in the environment's file namespace id. */
	readonly name: string;
	/** Directory inside the machine that holds one working directory per conversation. */
	readonly workspace: string;
	/** The address the host reaches the machine at, once it has started; optional. */
	readonly address?: string;
	/**
	 * Boot the machine unless it is already running, then return the command that starts the pi-env daemon in it,
	 * before the daemon's `serve` arguments.
	 */
	start(): Promise<readonly string[]>;
	/**
	 * Shut the machine down. Its disk is kept, so the next `start()` finds the same files. A saved machine is
	 * discarded, so the next `start()` boots cold.
	 */
	stop(): Promise<void>;
	/**
	 * Save the whole machine, memory included, and shut it down, so the next `start()` restores it with its processes
	 * as they were. Resolves `"stopped"` when the machine could not be saved and was stopped instead. Optional: a
	 * machine without it is stopped when idle.
	 */
	suspend?(): Promise<"suspended" | "stopped">;
	/**
	 * The command that starts the daemon as `account`, a Linux account the machine makes if it does not have one yet,
	 * from the command `start()` returned. Optional, with `accountWorkspace()`: a machine without them has one account.
	 */
	accountCommand?(command: readonly string[], account: string): readonly string[];
	/** The directory inside the machine that holds `account`'s working directories, in its home. */
	accountWorkspace?(account: string): string;
}

/** A Linux account name: lower case letters, digits, `-` and `_`, starting with a letter, at most 32 characters. */
const ACCOUNT = /^[a-z][a-z0-9_-]{0,31}$/;

export interface MicrovmComputerOptions {
	/**
	 * Stop the machine after this long with no request in flight; the next tool call boots it again. Default 10
	 * minutes; 0 keeps it running until `stop()` or `close()`.
	 */
	readonly idleTimeoutMs?: number;
	/**
	 * What to do with the machine when it is idle and at `close()`: `"snapshot"`, the default, saves it with
	 * `vm.suspend()` so the next tool call finds its processes as they were; `"stop"` shuts it down, keeping only its
	 * disk. A machine that cannot be saved is stopped either way.
	 */
	readonly idle?: "snapshot" | "stop";
	/** Lifecycle messages and the daemon's diagnostics. */
	readonly onLog?: (text: string) => void;
	/**
	 * Where to record boots, restores, saves and stops: spans `gbot.computer.start`, `gbot.computer.suspend` and
	 * `gbot.computer.stop`, and histograms of how long starts and saves take. `gbot serve` passes the agent's.
	 */
	readonly telemetry?: TelemetryContext;
}

/**
 * What `microvmComputer()` returns: a factory for `AgentHost.open({ env })`, plus control over the machine. Each
 * environment it builds works until the machine is saved or stopped, and the next one brings the machine back.
 * pi-durable builds one for each tool call, so tools always get a live one; code that keeps one longer asks again.
 */
export interface MicrovmComputer {
	(target: EnvTarget, context?: Context): Promise<RemoteExecutionEnv>;
	readonly vm: MicroVm;
	/**
	 * The same machine as the Linux account `account`: its tools run as that account, in working directories under
	 * its home, so one user's shell cannot read another's files. Throws for a machine with one account.
	 */
	forAccount(account: string): (target: EnvTarget, context?: Context) => Promise<RemoteExecutionEnv>;
	/** Whether the machine is up as far as this computer knows. */
	readonly running: boolean;
	/** Whether this computer saved the machine and the next tool call will restore it. */
	readonly suspended: boolean;
	/** Boot now instead of at the first tool call. */
	start(): Promise<void>;
	/**
	 * Save the machine now, whatever `idle` says, so the next tool call restores it. Requests still in flight fail. A
	 * machine that cannot be saved is stopped.
	 */
	suspend(): Promise<void>;
	/**
	 * Stop the machine now and discard a saved one. Requests still in flight fail; the next tool call boots it cold.
	 */
	stop(): Promise<void>;
	/** Save or stop the machine, as `idle` says, and stop the idle timer, for shutdown. */
	close(): Promise<void>;
}

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Give an agent a machine of its own: each conversation gets a working directory under `vm.workspace`, and tools reach
 * it through a pi-env `RemoteExecutionEnv`. The machine boots at the first tool call. After `idleTimeoutMs` without
 * requests it is saved, memory included, when the machine supports it, and stopped otherwise; the next tool call
 * restores or boots it. Its disk outlives it either way, so the files are always there.
 */
export function microvmComputer(vm: MicroVm, options: MicrovmComputerOptions = {}): MicrovmComputer {
	const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
	const save = (options.idle ?? "snapshot") === "snapshot";
	const log = options.onLog ?? (() => {});
	const telemetry = options.telemetry ?? NOOP_TELEMETRY_CONTEXT;
	/** One daemon connection per account; `""` is the machine's own. */
	const connections = new Map<string, TrackedConnection>();
	let running = false;
	let suspended = false;
	let inFlight = 0;
	let idleTimer: NodeJS.Timeout | undefined;
	// Boots and shutdowns run one at a time, in the order asked.
	let lifecycle: Promise<unknown> = Promise.resolve();
	const serially = <T>(step: () => Promise<T>): Promise<T> => {
		const next = lifecycle.then(step, step);
		lifecycle = next.catch(() => {});
		return next;
	};

	const boot = () =>
		serially(async () => {
			const started = Date.now();
			if (running) return await vm.start();
			const mode = suspended ? "restore" : "boot";
			const command = await telemetry.startSpan(
				{ name: "gbot.computer.start", attributes: { "gbot.computer": vm.name, "gbot.computer.mode": mode } },
				async (span) => {
					const command = await vm.start();
					span.metrics?.histogram("gbot.computer.start.duration", { unit: "ms" }).record(Date.now() - started, {
						mode,
					});
					return command;
				},
			);
			log(`${vm.name}: up in ${Date.now() - started} ms\n`);
			running = true;
			suspended = false;
			return command;
		});

	/** Save the machine when `how` is "suspend" and it can be saved; otherwise stop it. */
	const shutdown = (why: string, how: "suspend" | "stop") =>
		serially(async () => {
			clearTimeout(idleTimer);
			idleTimer = undefined;
			for (const open of connections.values()) open.close();
			connections.clear();
			if (how === "suspend" && vm.suspend !== undefined) {
				if (!running) return;
				log(`${vm.name}: suspending (${why})\n`);
				const started = Date.now();
				const suspend = vm.suspend.bind(vm);
				const outcome = await telemetry.startSpan(
					{ name: "gbot.computer.suspend", attributes: { "gbot.computer": vm.name, "gbot.computer.why": why } },
					async (span) => {
						const outcome = await suspend();
						span.setAttributes({ "gbot.computer.outcome": outcome });
						span.metrics
							?.histogram("gbot.computer.suspend.duration", { unit: "ms" })
							.record(Date.now() - started, { outcome });
						return outcome;
					},
				);
				running = false;
				suspended = outcome === "suspended";
				log(suspended ? `${vm.name}: saved in ${Date.now() - started} ms\n` : `${vm.name}: stopped instead\n`);
				return;
			}
			// An explicit stop also discards a saved machine.
			if (!running && !(how === "stop" && suspended)) return;
			log(`${vm.name}: stopping (${why})\n`);
			await telemetry.startSpan(
				{ name: "gbot.computer.stop", attributes: { "gbot.computer": vm.name, "gbot.computer.why": why } },
				() => vm.stop(),
			);
			running = false;
			suspended = false;
		});
	const policy = save ? "suspend" : "stop";

	const hooks = {
		begin() {
			inFlight++;
			clearTimeout(idleTimer);
			idleTimer = undefined;
		},
		end() {
			inFlight--;
			if (inFlight === 0 && idleTimeoutMs > 0) {
				idleTimer = setTimeout(() => {
					if (inFlight === 0)
						void shutdown(`idle for ${idleTimeoutMs} ms`, policy).catch((error: unknown) =>
							log(`${vm.name}: ${error instanceof Error ? error.message : String(error)}\n`),
						);
				}, idleTimeoutMs);
				idleTimer.unref();
			}
		},
	};

	const current = (account = ""): TrackedConnection => {
		let open = connections.get(account);
		if (open === undefined) {
			const command =
				account === ""
					? boot
					: async () => (vm.accountCommand as NonNullable<MicroVm["accountCommand"]>)(await boot(), account);
			open = new TrackedConnection({ command, onLog: options.onLog }, hooks);
			connections.set(account, open);
		}
		return open;
	};

	const environment = async (account: string, workspace: string, target: EnvTarget, context: Context) => {
		const cwd = target.cwd ?? `${workspace}/${safeSegment(String(target.conversationId))}`;
		const id = account === "" ? `gbot-vm:${vm.name}` : `gbot-vm:${vm.name}:${account}`;
		const env = new RemoteExecutionEnv({ connection: current(account), id, cwd });
		const created = await env.createDir(cwd, { recursive: true }, context);
		if (!created.ok) throw created.error;
		return env;
	};

	const computer = (target: EnvTarget, context: Context = BACKGROUND_CONTEXT) =>
		environment("", vm.workspace, target, context);

	const forAccount = (account: string) => {
		if (vm.accountCommand === undefined || vm.accountWorkspace === undefined) {
			throw new Error(`${vm.name} has one account: it cannot run tools as ${account}`);
		}
		if (!ACCOUNT.test(account)) throw new Error(`${account} is not a Linux account name`);
		const workspace = vm.accountWorkspace(account);
		return (target: EnvTarget, context: Context = BACKGROUND_CONTEXT) =>
			environment(account, workspace, target, context);
	};

	return Object.defineProperties(computer, {
		vm: { value: vm },
		forAccount: { value: forAccount },
		running: { get: () => running },
		suspended: { get: () => suspended },
		start: {
			value: async () => {
				hooks.begin();
				try {
					await current().info();
				} finally {
					hooks.end();
				}
			},
		},
		suspend: { value: () => shutdown("asked to suspend", "suspend") },
		stop: { value: () => shutdown("asked to stop", "stop") },
		close: { value: () => shutdown("closing", policy) },
	}) as MicrovmComputer;
}

/** A pi-env connection that reports when requests start and settle, so the computer knows when it is idle. */
class TrackedConnection extends Connection {
	readonly #hooks: { begin(): void; end(): void };

	constructor(options: ConnectionOptions, hooks: { begin(): void; end(): void }) {
		super(options);
		this.#hooks = hooks;
	}

	override async request(op: string, json: Record<string, unknown>, options?: RequestOptions) {
		this.#hooks.begin();
		try {
			return await super.request(op, json, options);
		} finally {
			this.#hooks.end();
		}
	}
}

export function safeSegment(id: string): string {
	return id.replace(/[^A-Za-z0-9._-]/g, "_");
}
