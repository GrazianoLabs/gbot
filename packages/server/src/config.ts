// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { HarnessOptions, ModelRef } from "@earendil-works/pi-durable";
import { NOOP_TELEMETRY_CONTEXT } from "@earendil-works/pi-telemetry";
import { localComputer } from "@gbot/computer";
import type { AgentDefinition } from "@gbot/sdk";
import type { Product } from "./api.ts";
import { Compaction, type CompactionSettings } from "./compaction.ts";
import type { EmailSettings } from "./email.ts";
import { type RetentionSettings, validateRetention } from "./erasure.ts";
import type { FeedbackSettings } from "./feedback.ts";
import type { GymSettings } from "./gym.ts";
import type { HelperSettings } from "./helpers.ts";
import { type JobModels, validateJobModels } from "./jobs.ts";
import { type TurnLimits, validateLimits } from "./limits.ts";
import { Mcp, type McpComputer, type McpOptions, type McpServerSet, type McpServerSettings } from "./mcp.ts";
import { OAUTH_CALLBACK_PATH, OAuthStore } from "./mcp-oauth.ts";
import { ManagedMcp, managedMcpFile } from "./mcp-servers.ts";
import { Memory, type MemoryOptions, type MemorySettings } from "./memory.ts";
import { compilePolicy, type ModelPolicy } from "./model-policy.ts";
import { type ProviderSettings, validateProviders } from "./providers.ts";
import type { ReviewSettings } from "./review.ts";
import { type RoutineSpec, routineInput } from "./routines.ts";
import type { SecretSettings, Secrets } from "./secrets.ts";
import type { TelegramSettings } from "./telegram.ts";
import type { OtlpOptions, TelemetryContext } from "./telemetry.ts";
import type { BudgetOptions } from "./usage.ts";
import { type RolesSettings, type UsersSettings, validateUsers } from "./users.ts";

/**
 * Where the agent's computer comes from: `"local"`, or a function that builds one, such as `firecrackerComputer()`.
 * The function gets the storage directory, the agent's name, and the agent's telemetry, which
 * `firecrackerComputer({ telemetry })` records its boots and saves in.
 */
export type ComputerSetting =
	| "local"
	| ((paths: {
			readonly storage: string;
			readonly agent: string;
			readonly telemetry: TelemetryContext;
	  }) => NonNullable<HarnessOptions["env"]>);

/** One agent a server hosts, and what belongs to it alone. An entry of `agents`, or the top level of a config. */
export interface AgentConfig {
	/** The agent, made with `defineAgent()`. Its name names its storage, `<storage>/<name>.sqlite`, and its API paths. */
	readonly agent: AgentDefinition;
	/** Replaces the agent's model, for example to run the same agent on Haiku 5.5. */
	readonly model?: ModelRef;
	/**
	 * The models of the agent's side jobs: `helpers` (the built-in `general` helper), `compaction` (summaries),
	 * `reviewer` (auto-review) and `feedbackJudge` (the nightly judge). Each defaults to Claude Haiku 5.5, or to the
	 * agent's own model when Haiku has no key. A job's own setting, such as `review.model`, wins over this.
	 */
	readonly models?: JobModels;
	/** Ordered, approved inference routes. Replaces model and models when present. */
	readonly modelPolicy?: ModelPolicy;
	/** The agent's computer. Default `"local"`: a directory per conversation under `<storage>/computer`. */
	readonly computer?: ComputerSetting;
	/**
	 * With `users`, whose computer each user's conversation (and its helpers) works on. `account` (default): the same
	 * machine, as a Linux account of the user's own, `gbot-<name>`, so one user's shell cannot read another's files;
	 * the first owner keeps the machine's own account. `vm`: a machine of each user's own, built by `computer` with
	 * the agent name `<agent>-<user>`. `shared`: everyone on the first owner's computer.
	 */
	readonly computerPerUser?: "account" | "vm" | "shared";
	/** How the router turns inbound messages into agent inputs. */
	readonly router?: RouterSettings;
	/**
	 * Routines the server keeps in step with this list at each start: new ones are created, changed ones replaced,
	 * removed ones deleted. Routines the agent made with its `schedule` tool are its own and stay.
	 */
	readonly routines?: readonly RoutineSpec[];
	/**
	 * The email channel through Twilio SendGrid: owners email the agent at `from` and get its answers as replies.
	 * Agents on one server share one Inbound Parse URL; each email goes to the agent whose `from` it was sent to.
	 */
	readonly email?: EmailSettings;
	/** The Telegram channel: the owner messages the agent's own bot. Each agent needs its own bot. */
	readonly telegram?: TelegramSettings;
	/**
	 * The people the agent serves, by name: each with a role (`owner`, `member` or `guest`), the email addresses and
	 * Telegram IDs they write from, and an API token. Each user talks to the agent in a conversation of their own. With
	 * `users`, leave out the channels' `owners`. Without it, the channels' `owners` are the one owner.
	 */
	readonly users?: UsersSettings;
	/** Changes to what each role may use, for every user with that role: `{ guest: { tools: { allow: [...] } } }`. */
	readonly roles?: RolesSettings;
	/**
	 * Approval gates. Tools marked with `requireApproval()` always ask the owner first; `tools` gates more by name,
	 * such as `bash`. `timeoutMs`: how long the owner has to answer before a call is denied (default 24 hours).
	 */
	readonly approvals?: ApprovalConfig;
	/**
	 * Layered memory: a core profile, dated logs, a scratchpad, searchable notes and Markdown skills. On by default;
	 * `false` turns it off. `skills` is a directory of skills, or several, relative to the config file.
	 */
	readonly memory?: MemorySettings | false;
	/**
	 * Context management: compact at 70% of the model's window with a Haiku summary, keep the last 10 turns word for
	 * word, and offload tool output over 8 KB to a file. On by default; `false` turns off automatic compaction and
	 * offloading.
	 */
	readonly compaction?: CompactionSettings | false;
	/**
	 * MCP servers whose tools the agent gets as `mcp__<server>__<tool>`: remote ones by `url`, or run on the host by
	 * `command`. Tools a server does not mark read-only need the owner's approval unless `approval: "none"`.
	 */
	readonly mcp?: Readonly<Record<string, McpServerSettings>>;
	/**
	 * Let owners add and remove MCP servers while the agent runs, through the API (`PUT /v1/mcp/servers/<name>`), the
	 * dashboard's MCP tab or a command built on them. They are kept in `<storage>/mcp-servers/<agent name>.json`, in
	 * Claude Code's `mcpServers` format, with header and environment values encrypted under `GBOT_SECRET_KEY`; servers
	 * in `mcp` keep their names. A change restarts `gbot serve` in place, so the agent has the new tools at once. Off
	 * unless `true`: a server added this way can run any command on the host.
	 */
	readonly manageMcp?: boolean;
	/**
	 * Helpers, sub-agents the agent starts with its `helper` tool: named profiles (plus the built-in `general` on Claude
	 * Haiku 5.5), how many work at once, and each message's token budget. On unless `false`.
	 */
	readonly helpers?: HelperSettings | false;
	/**
	 * Secrets the agent uses by placeholder (`$GBOT_SECRET_<NAME>`) without seeing them, by name: the environment
	 * variable that holds each, and the tools that may use it (default `bash`). Known values are redacted from every
	 * tool result.
	 */
	readonly secrets?: Readonly<Record<string, SecretSettings>>;
	/**
	 * Auto-review of `bash` and of tools marked with `requireReview()`: static rules, then a small model that allows,
	 * denies or asks the owner. On unless `false`.
	 */
	readonly review?: ReviewSettings | false;
	/**
	 * A daily spending limit. Once the agent's model requests reach it, the agent skips routines and background
	 * messages until the next day (in the server's time zone), keeps answering the owner, and tells the owner once.
	 */
	readonly budget?: BudgetOptions;
	/**
	 * What one turn may do before it is ended unanswered: `maxSteps` model requests and `maxToolCalls` tool calls. Off
	 * unless set.
	 */
	readonly limits?: TurnLimits;
	/**
	 * With `users`: erase a user's conversation once nothing has been said in it for `idleDays` days. The first owner's
	 * conversation is never erased. Off unless set; a conversation can also be erased on request, see `Erasure`.
	 */
	readonly retention?: RetentionSettings;
	/**
	 * Feedback on the agent's turns: thumbs buttons under Telegram answers, `+1`/`-1` email replies, implicit signals,
	 * and an opt-in nightly judge. They become the turns' rewards in the rollout export. On unless `false`.
	 */
	readonly feedback?: FeedbackSettings | false;
	/**
	 * The NeMo Gym agent endpoint, `POST /v1/agents/<name>/gym/run`: runs a Gym input line on a fresh copy of the agent
	 * in a simulated world and answers with the rollout. Off unless set; `true` is `{}`.
	 */
	readonly gym?: GymSettings | boolean;
}

/** Where `gbot serve` sends spans and metrics. Metrics are also served at `/metrics` either way. */
export interface TelemetrySettings {
	/** An OTLP/HTTP collector, such as `honeycomb()`. Off unless set. */
	readonly otlp?: OtlpOptions;
	/** `service.name`; default `gbot`. */
	readonly serviceName?: string;
}

export interface ApprovalConfig {
	readonly tools?: readonly string[];
	readonly timeoutMs?: number;
	/**
	 * With `users`: users besides the owners who may decide a tool's requests, by tool name (`mcp__github__*` matches
	 * by prefix), such as `{ send_email: ["ann"] }`. No one decides their own call's request unless they are an owner.
	 */
	readonly approvers?: Readonly<Record<string, readonly string[]>>;
	/**
	 * Tools that ask before every call, even after the owner chose "always allow" (`mcp__github__*` matches by
	 * prefix). MCP tools their server marks destructive (`destructiveHint`) ask always without being named here.
	 */
	readonly alwaysAsk?: readonly string[];
}

/**
 * A gbot server's configuration, the default export of `gbot.config.ts`. Relative paths are relative to the config
 * file's directory. Keep secrets out of it: read them from the environment, as `token: process.env.GBOT_TOKEN`.
 */
export interface GbotConfig extends Partial<AgentConfig> {
	/**
	 * The agents this server hosts, each with its own storage, router, routines and channels. Give either `agents` or
	 * the fields of one agent (`agent`, `model`, `models`, `computer`, `router`, `routines`, `email`, `telegram`, `users`, `roles`, `approvals`, `memory`,
	 * `compaction`, `mcp`, `manageMcp`, `budget`, `limits`, `retention`) at the top level, not both.
	 */
	readonly agents?: readonly AgentConfig[];
	/**
	 * OpenAI-compatible model servers, such as vLLM, Ollama or llama.cpp, by the provider name agents use in `model`:
	 * `providers: { local: { baseUrl: "http://127.0.0.1:11434/v1", models: [{ id: "qwen3:14b" }] } }` and then
	 * `model: { provider: "local", modelId: "qwen3:14b" }`. Anthropic, OpenAI, xAI and OpenRouter need no entry.
	 */
	readonly providers?: ProviderSettings;
	/** Storage directory, shared by the agents: each lives in `<storage>/<agent name>.sqlite`. Default `.data`. */
	readonly storage?: string;
	/**
	 * Keep the agents in Postgres instead of SQLite files: each in its own schema, `<schemaPrefix>_<agent name>`.
	 * The storage directory still holds files such as offloaded tool output and skills.
	 */
	readonly postgres?: {
		/** A `postgres://` connection string. Read it from the environment, such as `process.env.GBOT_DATABASE_URL`. */
		readonly url: string;
		/** Default `gbot`. */
		readonly schemaPrefix?: string;
	};
	/** The HTTP and WebSocket API of `gbot serve`, for every agent on the server. */
	readonly http?: {
		/** `host:port`. Default `127.0.0.1:8080`. */
		readonly listen?: string;
		/** Bearer token clients must send. Default: `GBOT_TOKEN`, else a new random one each start. */
		readonly token?: string;
		/**
		 * The URL the API is reached at from outside, such as `https://gbot.example.com` through a tunnel. MCP servers with
		 * `oauth` send the browser back to `<publicUrl>/v1/oauth/callback`. Without it they send it back to this
		 * machine, as `http://localhost:<port>/v1/oauth/callback`, which works for sign-ins in a browser on this machine.
		 */
		readonly publicUrl?: string;
	};
	/**
	 * The product this server runs as, such as an agent shipped as its own app: the dashboard shows its name and
	 * version instead of gbot's, and `GET /v1/health` returns it as `product` (its `version` stays gbot's).
	 */
	readonly product?: Product;
	/** Telemetry for every agent on the server: where spans and metrics go. */
	readonly telemetry?: TelemetrySettings;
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

/** The agents a config hosts: its `agents`, or the one agent at its top level. */
export function agentConfigs(config: GbotConfig): readonly AgentConfig[] {
	if (config.agents !== undefined) return config.agents;
	if (config.agent === undefined) return [];
	const {
		agent,
		model,
		models,
		modelPolicy,
		computer,
		computerPerUser,
		router,
		routines,
		email,
		telegram,
		users,
		roles,
		approvals,
		memory,
		compaction,
		mcp,
		manageMcp,
		review,
		budget,
		secrets,
		helpers,
		limits,
		retention,
		feedback,
		gym,
	} = config;
	return [
		{
			agent,
			model,
			models,
			modelPolicy,
			computer,
			computerPerUser,
			router,
			routines,
			email,
			telegram,
			users,
			roles,
			approvals,
			memory,
			compaction,
			mcp,
			manageMcp,
			review,
			budget,
			secrets,
			helpers,
			limits,
			retention,
			feedback,
			gym,
		},
	];
}

/**
 * The agent's memory as configured, or `undefined` with `memory: false`. Skills from `memory.skills` (relative to the
 * config file); skills the agent writes go to `<storage>/skills/<agent name>`.
 */
export function configuredMemory(
	config: ResolvedConfig,
	agentConfig: AgentConfig,
	approvals?: MemoryOptions["approvals"],
	now?: MemoryOptions["now"],
): Memory | undefined {
	if (agentConfig.memory === false) return undefined;
	const settings = agentConfig.memory ?? {};
	const base = config.file === undefined ? process.cwd() : dirname(config.file);
	const skills =
		settings.skills === undefined
			? undefined
			: [settings.skills].flat().map((dir) => (isAbsolute(dir) ? dir : join(base, dir)));
	return new Memory({
		...settings,
		skills,
		ownSkills: join(config.storage, "skills", agentConfig.agent.name),
		approvals,
		...(now === undefined ? {} : { now }),
	});
}

/**
 * The agent's context management as configured, or `undefined` with `compaction: false`. Long tool output goes to
 * `<storage>/outputs/<agent name>`.
 */
export function configuredCompaction(
	config: ResolvedConfig,
	agentConfig: AgentConfig,
	onLog?: (line: string) => void,
	/** The summary model when `compaction.model` is not set, from `resolveJobModels()`. */
	summaryModel?: ModelRef,
	routeJob?: import("./generation-routing.ts").JobCompletion,
): Compaction | undefined {
	if (agentConfig.compaction === false) return undefined;
	return new Compaction({
		...(summaryModel === undefined ? {} : { model: summaryModel }),
		...agentConfig.compaction,
		routeJob,
		outputs: join(config.storage, "outputs", agentConfig.agent.name),
		onLog,
	});
}

/**
 * The agent's MCP servers as configured, connected, or `undefined` without `mcp` or `manageMcp`. With `manageMcp`,
 * the servers kept in the storage join those of the config. Tool lists are cached in `<storage>/mcp/<agent name>`.
 */
export async function configuredMcp(
	config: ResolvedConfig,
	agentConfig: AgentConfig,
	onLog?: (line: string) => void,
	/**
	 * The agent's computer, for servers with `runOn: "computer"`; its secrets, for their `secrets`; and for servers with
	 * `oauth`, the user a conversation belongs to and the owner's name. `onChange` installs the tools again after a
	 * reload; without it, `onToolsChanged` is called when the tools should change at the next start.
	 */
	machine: {
		readonly computer?: unknown;
		readonly secrets?: Secrets;
		readonly userOf?: McpOptions["userOf"];
		readonly owner?: string;
		readonly onToolsChanged?: McpOptions["onToolsChanged"];
		readonly onChange?: McpOptions["onChange"];
	} = {},
): Promise<Mcp | undefined> {
	const managed = configuredManagedMcp(config, agentConfig);
	if ((agentConfig.mcp === undefined || Object.keys(agentConfig.mcp).length === 0) && managed === undefined) {
		return undefined;
	}
	const base = config.file === undefined ? process.cwd() : dirname(config.file);
	const own = Object.fromEntries(
		Object.entries(agentConfig.mcp ?? {}).map(([name, server]) => [
			name,
			server.cwd === undefined || isAbsolute(server.cwd) ? server : { ...server, cwd: join(base, server.cwd) },
		]),
	);
	let oauth: OAuthStore | undefined;
	// The config's servers and those kept in the storage, read at start and again at every reload.
	const load = async (): Promise<McpServerSet> => {
		const problems: Record<string, string> = {};
		const added: Record<string, McpServerSettings> = {};
		let disabled: string[] = [];
		if (managed !== undefined) {
			const loaded = await managed.load();
			disabled = loaded.disabled;
			Object.assign(problems, loaded.problems);
			for (const [name, settings] of Object.entries(loaded.servers)) {
				if (own[name] !== undefined) problems[name] = `the config file has a server named ${name} too; it wins`;
				else added[name] = settings;
			}
			for (const [name, problem] of Object.entries(problems)) onLog?.(`mcp: ${name} not started: ${problem}`);
		}
		const servers = { ...added, ...own };
		const wantsOAuth = Object.entries(servers).some(
			([name, server]) => server.oauth !== undefined && !disabled.includes(name),
		);
		if (wantsOAuth && oauth === undefined) {
			try {
				oauth = new OAuthStore({
					callbackUrl: `${oauthBase(config)}${OAUTH_CALLBACK_PATH}`,
					file: join(config.storage, "oauth", `${agentConfig.agent.name}.enc`),
					onLog,
				});
			} catch (error) {
				// A server added at run time must not keep the agent from starting: it waits for the key instead.
				if (Object.values(own).some((server) => server.oauth !== undefined)) throw error;
				for (const [name, server] of Object.entries(servers)) {
					if (server.oauth === undefined || disabled.includes(name)) continue;
					problems[name] = (error as Error).message;
					delete servers[name];
					onLog?.(`mcp: ${name} not started: ${(error as Error).message}`);
				}
			}
		}
		return {
			servers,
			problems,
			added: Object.keys(added),
			disabled,
			...(oauth === undefined ? {} : { oauth }),
		};
	};
	const first = await load();
	const computer = machine.computer as Partial<McpComputer> | undefined;
	return Mcp.open({
		...first,
		// Users and the owner's name matter only for OAuth servers, which a reload may add.
		...(machine.userOf === undefined ? {} : { userOf: machine.userOf }),
		...(machine.owner === undefined ? {} : { owner: machine.owner }),
		load,
		cache: join(config.storage, "mcp", agentConfig.agent.name),
		onLog,
		...(machine.onToolsChanged === undefined ? {} : { onToolsChanged: machine.onToolsChanged }),
		...(machine.onChange === undefined ? {} : { onChange: machine.onChange }),
		...(typeof computer?.command === "function" ? { computer: computer as McpComputer } : {}),
		...(machine.secrets === undefined ? {} : { secret: (name: string) => machine.secrets?.value(name) }),
	});
}

/** The servers an agent keeps in its storage, with `manageMcp`. */
export function configuredManagedMcp(config: ResolvedConfig, agentConfig: AgentConfig): ManagedMcp | undefined {
	if (agentConfig.manageMcp !== true) return undefined;
	return new ManagedMcp({ file: managedMcpFile(config.storage, agentConfig.agent.name) });
}

/**
 * Where OAuth sign-ins come back to: `http.publicUrl`, else this machine at the API's port (`localhost` for a wildcard
 * or loopback address), so a sign-in in a browser on the same machine works without a tunnel.
 */
export function oauthBase(config: ResolvedConfig): string {
	if (config.http?.publicUrl) return config.http.publicUrl.replace(/\/+$/, "");
	const listen = config.http?.listen ?? "127.0.0.1:8080";
	const match = /^\[?([^\]]*?)\]?:(\d+)$/.exec(listen);
	const host = match?.[1] ?? "127.0.0.1";
	const port = match?.[2] ?? "8080";
	const loopback = ["", "0.0.0.0", "::", "127.0.0.1", "::1", "localhost"].includes(host);
	return `http://${loopback ? "localhost" : host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** The agent as configured: its model replaced by `model` when set. */
export function configuredAgent(config: AgentConfig): AgentDefinition {
	const policy = config.modelPolicy;
	const alias = policy?.routes.primary.order[0];
	const selected = alias === undefined ? undefined : policy?.catalog[alias];
	const model = selected ? { provider: selected.provider, modelId: selected.modelId } : config.model;
	return model === undefined ? config.agent : Object.freeze({ ...config.agent, model });
}

/**
 * The agent's computer as configured. A local computer lives in `<storage>/computer` for a single agent, and in
 * `<storage>/computer/<agent name>` when the config lists `agents`.
 */
export function configuredComputer(
	config: ResolvedConfig,
	agentConfig: AgentConfig = agentConfigs(config)[0] as AgentConfig,
	telemetry: TelemetryContext = NOOP_TELEMETRY_CONTEXT,
	name: string = agentConfig.agent.name,
): NonNullable<HarnessOptions["env"]> {
	const computer = agentConfig.computer ?? "local";
	if (computer === "local") {
		const root =
			config.agents === undefined ? join(config.storage, "computer") : join(config.storage, "computer", name);
		return localComputer({ root });
	}
	return computer({ storage: config.storage, agent: name, telemetry });
}

function validate(config: GbotConfig, where: string): void {
	if (config === null || typeof config !== "object") throw new TypeError(`${where}: the config must be an object`);
	if (config.agents !== undefined) {
		const single = (
			[
				"agent",
				"model",
				"models",
				"modelPolicy",
				"computer",
				"computerPerUser",
				"router",
				"routines",
				"email",
				"telegram",
				"users",
				"roles",
				"approvals",
				"memory",
				"compaction",
				"mcp",
				"manageMcp",
				"secrets",
				"review",
				"budget",
				"helpers",
				"limits",
				"retention",
				"feedback",
				"gym",
			] as const
		).filter((field) => config[field] !== undefined);
		if (single.length > 0) {
			throw new TypeError(
				`${where}: with \`agents\`, put ${single.map((field) => `\`${field}\``).join(", ")} in an agent's entry`,
			);
		}
		if (!Array.isArray(config.agents) || config.agents.length === 0) {
			throw new TypeError(`${where}: \`agents\` must list at least one agent`);
		}
	} else if (config.agent === undefined) {
		throw new TypeError(`${where}: give \`agent\`, an agent made with defineAgent(), or \`agents\``);
	}
	if (config.providers !== undefined) validateProviders(config.providers, where);
	if (config.product !== undefined) {
		const { name, version } = config.product;
		if (typeof name !== "string" || name.trim() === "")
			throw new TypeError(`${where}: \`product.name\` must be a name`);
		if (version !== undefined && typeof version !== "string") {
			throw new TypeError(`${where}: \`product.version\` must be a string`);
		}
	}
	const names = new Set<string>();
	const addresses = new Set<string>();
	for (const entry of agentConfigs(config)) {
		const label = config.agents === undefined ? where : `${where}: agent ${entry?.agent?.name ?? "?"}`;
		validateAgent(entry, label);
		compilePolicy(entry, config.providers);
		if (names.has(entry.agent.name)) throw new TypeError(`${where}: two agents are named ${entry.agent.name}`);
		names.add(entry.agent.name);
		const from = entry.email?.from?.trim().toLowerCase();
		if (from !== undefined) {
			if (addresses.has(from)) throw new TypeError(`${where}: two agents send email as ${from}`);
			addresses.add(from);
		}
	}
}

function validateAgent(config: AgentConfig, where: string): void {
	if (
		config === null ||
		typeof config !== "object" ||
		config.agent === undefined ||
		typeof config.agent.name !== "string"
	) {
		throw new TypeError(`${where}: \`agent\` must be an agent made with defineAgent()`);
	}
	if (config.models !== undefined) validateJobModels(config.models, where);
	if (config.approvals?.approvers !== undefined) {
		if (config.users === undefined) throw new TypeError(`${where}: \`approvals.approvers\` needs \`users\``);
		for (const [tool, names] of Object.entries(config.approvals.approvers)) {
			for (const name of Array.isArray(names) ? names : [undefined]) {
				if (typeof name !== "string" || config.users[name] === undefined) {
					throw new TypeError(`${where}: approvals.approvers.${tool}: ${String(name)} is not a user`);
				}
			}
		}
	}
	if (config.users !== undefined) {
		validateUsers(config.users, config.roles, where);
		for (const channel of ["email", "telegram"] as const) {
			if (config[channel]?.owners !== undefined) {
				throw new TypeError(`${where}: with \`users\`, leave out ${channel}.owners and give each user's addresses`);
			}
		}
		const perUser = config.computerPerUser;
		if (perUser !== undefined && perUser !== "account" && perUser !== "vm" && perUser !== "shared") {
			throw new TypeError(`${where}: \`computerPerUser\` must be "account", "vm" or "shared"`);
		}
		if (perUser === "vm" && (config.computer ?? "local") === "local") {
			throw new TypeError(
				`${where}: \`computerPerUser: "vm"\` needs a \`computer\` function, such as firecrackerComputer()`,
			);
		}
	} else {
		if (config.roles !== undefined) throw new TypeError(`${where}: \`roles\` needs \`users\``);
		if (config.computerPerUser !== undefined) throw new TypeError(`${where}: \`computerPerUser\` needs \`users\``);
		if (config.email !== undefined && (config.email.owners ?? []).length === 0) {
			throw new TypeError(`${where}: email.owners: list at least one owner address, or give \`users\``);
		}
		if (config.telegram !== undefined && (config.telegram.owners ?? []).length === 0) {
			throw new TypeError(`${where}: telegram.owners: list the owner's Telegram user IDs, or give \`users\``);
		}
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
	if (config.limits !== undefined) validateLimits(config.limits, where);
	if (config.retention !== undefined) {
		if (config.users === undefined) throw new TypeError(`${where}: \`retention\` needs \`users\``);
		validateRetention(config.retention, where);
	}
	const batchMs = config.router?.batchMs;
	if (batchMs !== undefined && !(Number.isFinite(batchMs) && batchMs >= 0)) {
		throw new TypeError(`${where}: \`router.batchMs\` must be a number of milliseconds, 0 or more`);
	}
	const timeoutMs = config.approvals?.timeoutMs;
	if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
		throw new TypeError(`${where}: \`approvals.timeoutMs\` must be a positive number of milliseconds`);
	}
	const gated = config.approvals?.tools;
	if (gated !== undefined && !(Array.isArray(gated) && gated.every((name) => typeof name === "string"))) {
		throw new TypeError(`${where}: \`approvals.tools\` must list tool names`);
	}
	if (config.compaction !== undefined && config.compaction !== false) {
		try {
			new Compaction({ ...config.compaction, outputs: "" });
		} catch (error) {
			throw new TypeError(`${where}: ${(error as Error).message}`);
		}
	}
	const maxBatch = config.router?.maxBatch;
	if (maxBatch !== undefined && !(Number.isInteger(maxBatch) && maxBatch >= 1)) {
		throw new TypeError(`${where}: \`router.maxBatch\` must be a whole number, 1 or more`);
	}
}
