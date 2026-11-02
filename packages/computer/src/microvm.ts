import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { EnvTarget } from "@earendil-works/pi-durable";
import { Connection, type ConnectionOptions, RemoteExecutionEnv, type RequestOptions } from "@earendil-works/pi-env";

/**
 * A machine the agent's tools run on, reached through pi-env's daemon. `firecrackerVm()` is the real one; `testVm()`
 * stands in for it where there is no KVM.
 */
export interface MicroVm {
	/** Names the machine in logs and in the environment's file namespace id. */
	readonly name: string;
	/** Directory inside the machine that holds one working directory per conversation. */
	readonly workspace: string;
	/**
	 * Boot the machine unless it is already running, then return the command that starts the pi-env daemon in it,
	 * before the daemon's `serve` arguments.
	 */
	start(): Promise<readonly string[]>;
	/** Shut the machine down. Its disk is kept, so the next `start()` finds the same files. */
	stop(): Promise<void>;
}

export interface MicrovmComputerOptions {
	/**
	 * Stop the machine after this long with no request in flight; the next tool call boots it again. Default 10
	 * minutes; 0 keeps it running until `stop()` or `close()`.
	 */
	readonly idleTimeoutMs?: number;
	/** Lifecycle messages and the daemon's diagnostics. */
	readonly onLog?: (text: string) => void;
}

/** What `microvmComputer()` returns: a factory for `AgentHost.open({ env })`, plus control over the machine. */
export interface MicrovmComputer {
	(target: EnvTarget, context?: Context): Promise<RemoteExecutionEnv>;
	readonly vm: MicroVm;
	/** Whether the machine is up as far as this computer knows. */
	readonly running: boolean;
	/** Boot now instead of at the first tool call. */
	start(): Promise<void>;
	/** Stop the machine now. Requests still in flight fail; the next tool call boots it again. */
	stop(): Promise<void>;
	/** Stop the machine and the idle timer, for shutdown. */
	close(): Promise<void>;
}

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Give an agent a machine of its own: each conversation gets a working directory under `vm.workspace`, and tools reach
 * it through a pi-env `RemoteExecutionEnv`. The machine boots at the first tool call and stops after
 * `idleTimeoutMs` without requests. Its disk outlives it, so a stopped computer is rebuilt with the same files.
 */
export function microvmComputer(vm: MicroVm, options: MicrovmComputerOptions = {}): MicrovmComputer {
	const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
	const log = options.onLog ?? (() => {});
	let connection: TrackedConnection | undefined;
	let running = false;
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
			const command = await vm.start();
			if (!running) log(`${vm.name}: up in ${Date.now() - started} ms\n`);
			running = true;
			return command;
		});

	const shutdown = (why: string) =>
		serially(async () => {
			clearTimeout(idleTimer);
			idleTimer = undefined;
			connection?.close();
			connection = undefined;
			if (!running) return;
			log(`${vm.name}: stopping (${why})\n`);
			await vm.stop();
			running = false;
		});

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
					if (inFlight === 0) void shutdown(`idle for ${idleTimeoutMs} ms`);
				}, idleTimeoutMs);
				idleTimer.unref();
			}
		},
	};

	const current = (): TrackedConnection => {
		connection ??= new TrackedConnection({ command: boot, onLog: options.onLog }, hooks);
		return connection;
	};

	const computer = async (target: EnvTarget, context: Context = BACKGROUND_CONTEXT) => {
		const cwd = target.cwd ?? `${vm.workspace}/${safeSegment(String(target.conversationId))}`;
		const env = new RemoteExecutionEnv({ connection: current(), id: `gbot-vm:${vm.name}`, cwd });
		const created = await env.createDir(cwd, { recursive: true }, context);
		if (!created.ok) throw created.error;
		return env;
	};

	return Object.defineProperties(computer, {
		vm: { value: vm },
		running: { get: () => running },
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
		stop: { value: () => shutdown("asked to stop") },
		close: { value: () => shutdown("closing") },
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
