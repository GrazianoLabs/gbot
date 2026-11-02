import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { HarnessOptions, ModelRef } from "@earendil-works/pi-durable";
import { localComputer } from "@gbot/computer";
import type { AgentDefinition } from "@gbot/sdk";
import type { EmailSettings } from "./email.ts";
import { type RoutineSpec, routineInput } from "./routines.ts";
import type { TelegramSettings } from "./telegram.ts";

/** Where the agent's computer comes from: `"local"`, or a function that builds one, such as `firecrackerComputer()`. */
export type ComputerSetting = "local" | ((paths: { readonly storage: string }) => NonNullable<HarnessOptions["env"]>);

/**
 * A gbot server's configuration, the default export of `gbot.config.ts`. Relative paths are relative to the config
 * file's directory. Keep secrets out of it: read them from the environment, as `token: process.env.GBOT_TOKEN`.
 */
export interface GbotConfig {
	/** The agent this server hosts, made with `defineAgent()`. */
	readonly agent: AgentDefinition;
	/** Replaces the agent's model, for example to run the same agent on Haiku 5.5. */
	readonly model?: ModelRef;
	/** Storage directory: the agent lives in `<storage>/<agent name>.sqlite`. Default `.data`. */
	readonly storage?: string;
	/** The agent's computer. Default `"local"`: a directory per conversation under `<storage>/computer`. */
	readonly computer?: ComputerSetting;
	/** The HTTP and WebSocket API of `gbot serve`. */
	readonly http?: {
		/** `host:port`. Default `127.0.0.1:8080`. */
		readonly listen?: string;
		/** Bearer token clients must send. Default: `GBOT_TOKEN`, else a new random one each start. */
		readonly token?: string;
	};
	/** How the router turns inbound messages into agent inputs. */
	readonly router?: RouterSettings;
	/**
	 * Routines the server keeps in step with this list at each start: new ones are created, changed ones replaced,
	 * removed ones deleted. Routines the agent made with its `schedule` tool are its own and stay.
	 */
	readonly routines?: readonly RoutineSpec[];
	/**
	 * The email channel through Twilio SendGrid: owners email the agent and get its answers as replies. Keep the API
	 * key and the inbound secret in the environment (`SENDGRID_API_KEY`, `GBOT_EMAIL_SECRET`).
	 */
	readonly email?: EmailSettings;
	/**
	 * The Telegram channel: the owner messages the agent's bot and gets its answers in the same chat. Keep the bot
	 * token and the webhook secret in the environment (`TELEGRAM_BOT_TOKEN`, `GBOT_TELEGRAM_SECRET`).
	 */
	readonly telegram?: TelegramSettings;
	/** Serve the live view of the agent's screen next to the API (see `gbot view`). Off unless set. */
	readonly view?: {
		readonly listen?: string;
		readonly vnc?: string;
		readonly control?: boolean;
		readonly token?: string;
	};
}

export interface RouterSettings {
	/** How long to wait for more messages before submitting a batch, in ms. Default 800; 0 submits each at once. */
	readonly batchMs?: number;
	/** At most this many messages in one batch; a full batch is submitted at once. Default 4. */
	readonly maxBatch?: number;
}

/** A config with its paths made absolute. */
export interface ResolvedConfig extends GbotConfig {
	readonly storage: string;
	/** The config file, when the config came from one. */
	readonly file?: string;
}

/** Type-checks a config. `gbot.config.ts` exports `defineConfig({ ... })` as its default. */
export function defineConfig(config: GbotConfig): GbotConfig {
	validate(config, "defineConfig()");
	return Object.freeze({ ...config });
}

export const CONFIG_FILE = "gbot.config.ts";

/** Import a config file (default `./gbot.config.ts`) and resolve its paths against the file's directory. */
export async function loadConfig(path = CONFIG_FILE): Promise<ResolvedConfig> {
	const file = resolve(path);
	if (!existsSync(file)) throw new Error(`no config file at ${file}`);
	const module = (await import(pathToFileURL(file).href)) as { default?: GbotConfig };
	if (module.default === undefined)
		throw new Error(`${path} must export its config as default: export default defineConfig({ ... })`);
	return resolveConfig(module.default, dirname(file), file);
}

/** Resolve a config's relative paths against `base`. */
export function resolveConfig(config: GbotConfig, base = process.cwd(), file?: string): ResolvedConfig {
	validate(config, file ?? "config");
	const storage = config.storage ?? ".data";
	return { ...config, storage: isAbsolute(storage) ? storage : join(base, storage), file };
}

/** The agent as configured: its model replaced by `config.model` when set. */
export function configuredAgent(config: GbotConfig): AgentDefinition {
	return config.model === undefined ? config.agent : Object.freeze({ ...config.agent, model: config.model });
}

/** The agent's computer as configured. */
export function configuredComputer(config: ResolvedConfig): NonNullable<HarnessOptions["env"]> {
	const computer = config.computer ?? "local";
	if (computer === "local") return localComputer({ root: join(config.storage, "computer") });
	return computer({ storage: config.storage });
}

function validate(config: GbotConfig, where: string): void {
	if (config === null || typeof config !== "object") throw new TypeError(`${where}: the config must be an object`);
	if (config.agent === undefined || typeof config.agent.name !== "string") {
		throw new TypeError(`${where}: \`agent\` must be an agent made with defineAgent()`);
	}
	if (config.computer !== undefined && config.computer !== "local" && typeof config.computer !== "function") {
		throw new TypeError(
			`${where}: \`computer\` must be "local" or a function such as () => firecrackerComputer({ ... })`,
		);
	}
	const names = new Set<string>();
	for (const spec of config.routines ?? []) {
		try {
			routineInput(spec, "config");
		} catch (error) {
			throw new TypeError(`${where}: ${(error as Error).message}`);
		}
		if (names.has(spec.name)) throw new TypeError(`${where}: two routines are named ${spec.name}`);
		names.add(spec.name);
	}
	const batchMs = config.router?.batchMs;
	if (batchMs !== undefined && !(Number.isFinite(batchMs) && batchMs >= 0)) {
		throw new TypeError(`${where}: \`router.batchMs\` must be a number of milliseconds, 0 or more`);
	}
	const maxBatch = config.router?.maxBatch;
	if (maxBatch !== undefined && !(Number.isInteger(maxBatch) && maxBatch >= 1)) {
		throw new TypeError(`${where}: \`router.maxBatch\` must be a whole number, 1 or more`);
	}
}
