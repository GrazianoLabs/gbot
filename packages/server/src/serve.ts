// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// `gbot serve` as a library: one agent, its router, the HTTP and WebSocket API, and optionally the live view.

import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { HarnessOptions, ModelRef, Storage } from "@earendil-works/pi-durable";
import { AgentHost } from "./agent-host.ts";
import { type ApiServer, startApiServer, type Webhook } from "./api.ts";
import { Approvals } from "./approvals.ts";
import { Chats } from "./chats.ts";
import type { Compaction } from "./compaction.ts";
import {
	type AgentConfig,
	agentConfigs,
	configuredAgent,
	configuredCompaction,
	configuredComputer,
	configuredManagedMcp,
	configuredMcp,
	configuredMemory,
	type GbotConfig,
	type ResolvedConfig,
} from "./config.ts";
import { registerDatabase } from "./database.ts";
import { Delivery } from "./delivery.ts";
import { address, EmailChannel, emailWebhook } from "./email.ts";
import { Erasure } from "./erasure.ts";
import { Feedback } from "./feedback.ts";
import { routeJobs } from "./generation-routing.ts";
import { GymEndpoint } from "./gym.ts";
import { Helpers } from "./helpers.ts";
import { resolveJobModels } from "./jobs.ts";
import { Limits } from "./limits.ts";
import type { MailboxClient } from "./mailbox.ts";
import type { Mcp } from "./mcp.ts";
import { oauthWebhook } from "./mcp-oauth.ts";
import type { ManagedMcp } from "./mcp-servers.ts";
import type { Memory } from "./memory.ts";
import { compilePolicy, scopedModels } from "./model-policy.ts";
import { agentSchema, openPostgres } from "./postgres.ts";
import { checkModels, gbotModels, type ModelUse } from "./providers.ts";
import { Reviewer } from "./review.ts";
import { type MessageRouter, Outbox, Router } from "./router.ts";
import { Routines } from "./routines.ts";
import { RuntimeUsers } from "./runtime-users.ts";
import { Secrets } from "./secrets.ts";
import { SendEmail } from "./send-email.ts";
import { TelegramChannel } from "./telegram.ts";
import { GbotTelemetry } from "./telemetry.ts";
import { Usage } from "./usage.ts";
import { accountOf, userComputers } from "./user-computers.ts";
import { UserConversations, UserRouters, Users } from "./users.ts";
import { type HostPort, startViewServer, type ViewServer } from "./view.ts";

export interface StartGbotOptions {
	/**
	 * The model catalog and credentials. Default: `gbotModels()` with the config's `providers`, after a check that
	 * every agent's model exists and has its key.
	 */
	readonly models?: Models;
	/**
	 * Default: SQLite at `<storage>/<agent name>.sqlite`. With several agents, a function that gives each agent's
	 * storage by its name.
	 */
	readonly storage?: Storage | ((agent: string) => Storage | Promise<Storage>);
	readonly onReport?: HarnessOptions["onReport"];
	/** The Harness clock, for tests on a fake clock. */
	readonly now?: HarnessOptions["now"];
	readonly setTimer?: HarnessOptions["setTimer"];
	/** Where the email channel sends mail; tests point it at a fake SendGrid. */
	readonly sendgrid?: { readonly apiBase?: string; readonly fetch?: typeof fetch };
	/** How the email channel opens its IMAP mailbox; tests give a fake. */
	readonly mailbox?: {
		readonly connectMailbox?: () => Promise<MailboxClient>;
		readonly mailboxRetryMs?: readonly number[];
	};
	/** Waits between attempts of a failed email or Telegram send, in ms. Default `RETRY_DELAYS_MS` (about 22 h). */
	readonly retryDelaysMs?: readonly number[];
	/** Where the Telegram channel calls the Bot API; tests point it at a fake. */
	readonly telegram?: {
		readonly apiBase?: string;
		readonly fetch?: typeof fetch;
		readonly pollSeconds?: number;
		readonly pollRetryMs?: readonly number[];
	};
	/** Lines worth logging, such as viewers of the live view. */
	readonly onLog?: (line: string) => void;
	/**
	 * Restart the server in place: close it and start it again with the same config, as `gbot serve` does. Called after
	 * a change to an agent's MCP servers (`manageMcp`, or the owner's first OAuth sign-in), so the agent has the new
	 * tools. Without it, such changes wait for the next start.
	 */
	readonly restart?: () => void;
	/** Telemetry to record into instead of one made from `config.telemetry`; the caller closes it. */
	readonly telemetry?: GbotTelemetry;
}

/** One agent of a running server, with its router, routines and channels. */
export interface GbotAgent {
	readonly name: string;
	readonly host: AgentHost;
	/** Its router: with `users`, a `UserRouters` that gives each user's messages to their own conversation. */
	readonly router: MessageRouter;
	/** Its chats: the main one (the root conversation, where channels and routines go) and the owner's others. */
	readonly chats: Chats;
	/** The agent's users and their conversations, when the config has `users`. */
	readonly users?: UserConversations;
	readonly routines: Routines;
	/** The agent's approval gates: its pending and decided requests. */
	readonly approvals: Approvals;
	/** The `send_email` tool and its record, when `email.send` is set. */
	readonly sendEmail?: SendEmail;
	/** The agent's memory, unless `memory: false`. */
	readonly memory?: Memory;
	/** Context management, unless `compaction: false`. */
	readonly compaction?: Compaction;
	/** The auto-review of `bash` and marked tools, unless `review: false`. */
	readonly reviewer?: Reviewer;
	/** The agent's secrets, when `secrets` is set. */
	readonly secrets?: Secrets;
	/** The agent's helpers, unless `helpers: false`. */
	readonly helpers?: Helpers;
	/** The agent's turn limits, when `limits` is set. */
	readonly limits?: Limits;
	/** Erasure of users' conversations, on request and by `retention`, when the config has `users`. */
	readonly erasure?: Erasure;
	/** Making, changing and removing users while the server runs, when the config has `users`. */
	readonly userAdmin?: RuntimeUsers;
	/** The agent's MCP servers, when `mcp` is set. */
	readonly mcp?: Mcp;
	/** The MCP servers kept in the storage, with `manageMcp`. */
	readonly managedMcp?: ManagedMcp;
	readonly email?: EmailChannel;
	readonly telegram?: TelegramChannel;
	/** What the agent spends, per day and model, and its budget. */
	readonly usage: Usage;
	/** Feedback on the agent's turns, unless `feedback: false`. */
	readonly feedback?: Feedback;
	/** The NeMo Gym endpoint, when `gym` is set. */
	readonly gym?: GymEndpoint;
}

export interface Gbot {
	/** The agents, in the config's order. */
	readonly agents: readonly GbotAgent[];
	/** The first agent's, for a server with one agent. */
	readonly host: AgentHost;
	readonly router: MessageRouter;
	readonly users?: UserConversations;
	readonly routines: Routines;
	readonly approvals: Approvals;
	readonly sendEmail?: SendEmail;
	readonly memory?: Memory;
	/** Context management, unless `compaction: false`. */
	readonly compaction?: Compaction;
	/** The auto-review of `bash` and marked tools, unless `review: false`. */
	readonly reviewer?: Reviewer;
	/** The agent's secrets, when `secrets` is set. */
	readonly secrets?: Secrets;
	/** The agent's helpers, unless `helpers: false`. */
	readonly helpers?: Helpers;
	/** The agent's MCP servers, when `mcp` is set. */
	readonly mcp?: Mcp;
	readonly email?: EmailChannel;
	readonly telegram?: TelegramChannel;
	readonly api: ApiServer;
	readonly view?: ViewServer;
	/** The first agent's spending. */
	readonly usage: Usage;
	/** The first agent's feedback, unless `feedback: false`. */
	readonly feedback?: Feedback;
	/** The first agent's erasure, when its config has `users`. */
	readonly erasure?: Erasure;
	/** The first agent's users as an application manages them, when its config has `users`. */
	readonly userAdmin?: RuntimeUsers;
	/** Spans and metrics of every agent: `prometheus()` is what `/metrics` serves. */
	readonly telemetry: GbotTelemetry;
	/** One agent by name. */
	agent(name: string): GbotAgent | undefined;
	/** Submit what the routers hold, wait for it to be admitted, stop the API and the view, and close the agents. */
	close(): Promise<void>;
}

/** The address of the first agent's microVM that has started, for the live view. */
function microvmAddress(opened: readonly Opened[]): string | undefined {
	for (const agent of opened) {
		const address = (agent.env as { vm?: { address?: string } }).vm?.address;
		if (address !== undefined) return address;
	}
	return undefined;
}

interface Opened extends GbotAgent {
	readonly env: NonNullable<ReturnType<typeof configuredComputer>>;
	/** Computers of users' own, with computerPerUser "vm". */
	readonly userEnvs: readonly NonNullable<ReturnType<typeof configuredComputer>>[];
}

/**
 * Start a gbot server for a config: open its agents (each finishing whatever a previous process left), and serve
 * their API. This is what `gbot serve` runs.
 */
export async function startGbot(config: ResolvedConfig, options: StartGbotOptions = {}): Promise<Gbot> {
	const entries = agentConfigs(config);
	if (entries.length === 0) throw new Error("the config has no agent");
	if (entries.length > 1 && options.storage !== undefined && typeof options.storage !== "function") {
		throw new Error("with several agents, `storage` must be a function of the agent's name");
	}
	await mkdir(config.storage, { recursive: true });
	const models = options.models ?? (await configuredModels(config, options.onLog));
	const prepared = entries.map((entry) => compilePolicy(entry, config.providers, models));
	const telemetry =
		options.telemetry ??
		new GbotTelemetry({
			otlp: config.telemetry?.otlp,
			serviceName: config.telemetry?.serviceName,
			onLog: options.onLog,
		});
	const ownTelemetry = options.telemetry === undefined;
	const opened: Opened[] = [];
	let api: ApiServer | undefined;
	let view: ViewServer | undefined;
	const closeAgents = async () => {
		for (const agent of opened) {
			agent.approvals.close();
			agent.memory?.close();
			await agent.erasure?.close();
			await agent.feedback?.close();
			await agent.chats.close();
			await agent.router.close();
			await agent.usage.close();
			await agent.email?.close();
			await agent.telegram?.close();
			await agent.host.close();
			await agent.mcp?.close();
			for (const env of [agent.env, ...agent.userEnvs]) {
				const closable = env as { close?: () => Promise<void> };
				if (typeof closable.close === "function") await closable.close();
			}
		}
	};
	try {
		for (const { entry, refs } of prepared)
			opened.push(await openAgent(config, entry, scopedModels(models, refs), options, telemetry));
		const webhooks: Webhook[] = [];
		const mail = opened.flatMap((agent) => (agent.email === undefined ? [] : [agent.email]));
		const secrets = [...new Set(mail.flatMap((channel) => channel.inboundSecret ?? []))];
		if (secrets.length > 1) {
			throw new Error("the agents' email channels share one Inbound Parse URL: give them the same inboundSecret");
		}
		if (secrets[0] !== undefined) webhooks.push(emailWebhook(secrets[0], mail, options.onLog));
		const bots = new Map<string, string>();
		for (const agent of opened) {
			if (agent.telegram === undefined) continue;
			const other = bots.get(agent.telegram.botId);
			if (other !== undefined) throw new Error(`agents ${other} and ${agent.name} use the same Telegram bot`);
			bots.set(agent.telegram.botId, agent.name);
			if (agent.telegram.webhook !== undefined) webhooks.push(agent.telegram.webhook);
		}
		// Read at every sign-in: a reload can add an OAuth server.
		if (opened.some((agent) => agent.mcp !== undefined)) {
			const signIns = () => opened.flatMap((agent) => agent.mcp?.oauthCallback(agent.name, options.onLog) ?? []);
			webhooks.push(oauthWebhook(signIns, options.onLog));
		}
		api = await startApiServer({
			agents: opened,
			webhooks,
			listen: hostPort(config.http?.listen ?? "127.0.0.1:8080", "http.listen"),
			token: config.http?.token ?? (process.env.GBOT_TOKEN || undefined),
			telemetry: telemetry.root,
			metrics: () => telemetry.prometheus(),
			...(config.product === undefined ? {} : { product: config.product }),
			...(options.restart === undefined ? {} : { restart: options.restart }),
		});
		for (const agent of opened) await agent.telegram?.register();
		for (const agent of opened) agent.email?.start();
		if (config.view !== undefined) {
			view = await startViewServer({
				listen: hostPort(config.view.listen ?? "127.0.0.1:6080", "view.listen"),
				vnc:
					config.view.vnc !== undefined
						? hostPort(config.view.vnc, "view.vnc")
						: () => ({ host: microvmAddress(opened) ?? "172.16.0.2", port: 5900 }),
				control: config.view.control ?? false,
				token: config.view.token ?? (process.env.GBOT_VIEW_TOKEN || undefined),
				onLog: options.onLog,
			});
		}
	} catch (error) {
		await api?.close();
		await closeAgents();
		if (ownTelemetry) await telemetry.close();
		throw error;
	}
	const started = api;
	const first = opened[0] as Opened;
	const agents: GbotAgent[] = opened.map(({ env: _env, userEnvs: _userEnvs, ...agent }) => agent);
	return {
		agents,
		host: first.host,
		router: first.router,
		users: first.users,
		routines: first.routines,
		approvals: first.approvals,
		sendEmail: first.sendEmail,
		memory: first.memory,
		compaction: first.compaction,
		reviewer: first.reviewer,
		secrets: first.secrets,
		helpers: first.helpers,
		mcp: first.mcp,
		email: first.email,
		telegram: first.telegram,
		api: started,
		view,
		usage: first.usage,
		feedback: first.feedback,
		erasure: first.erasure,
		userAdmin: first.userAdmin,
		telemetry,
		agent: (name) => agents.find((agent) => agent.name === name),
		close: async () => {
			await started.close();
			await view?.close();
			await closeAgents();
			if (ownTelemetry) await telemetry.close();
		},
	};
}

/** Open one agent with its router, routines and channels. */
async function openAgent(
	config: ResolvedConfig,
	entry: AgentConfig,
	models: Models,
	options: StartGbotOptions,
	telemetry: GbotTelemetry,
): Promise<Opened> {
	const agent = configuredAgent(entry);
	const gymSettings = entry.gym === undefined || entry.gym === false ? undefined : entry.gym === true ? {} : entry.gym;
	if (
		gymSettings !== undefined &&
		entry.computer !== undefined &&
		entry.computer !== "local" &&
		!gymSettings.machine
	) {
		// A run must never get the host's shell in place of the agent's VM.
		throw new Error(
			`${agent.name}: gym needs gym.machine, such as firecrackerMachine(), for an agent whose computer is not local`,
		);
	}
	const outbox = new Outbox();
	const routines = new Routines({ now: options.now });
	const several = config.agents !== undefined;
	const onLog =
		options.onLog === undefined
			? undefined
			: several
				? (line: string) => options.onLog?.(`${agent.name}: ${line}`)
				: options.onLog;
	const secrets = entry.secrets === undefined ? undefined : new Secrets({ secrets: entry.secrets });
	const delivery = new Delivery({ retryDelaysMs: options.retryDelaysMs, onLog });
	const agentTelemetry = telemetry.forAgent(agent.name);
	const env = configuredComputer(config, entry, agentTelemetry);
	const users =
		entry.users === undefined
			? undefined
			: new UserConversations(new Users(entry.users, entry.roles), { now: options.now });
	// The open agent, once it is: its thresholds follow the model it runs on now; a reload installs its tools again.
	let running: AgentHost | undefined;
	const mcp = await configuredMcp(config, entry, onLog, {
		computer: env,
		secrets,
		// OAuth servers: each user's calls use their own tokens; a routine's use the owner's.
		...(users === undefined
			? {}
			: {
					userOf: async (id: unknown, read: unknown) => (await users.ownerOf(id as never, read as never))?.name,
					owner: users.users.primary.name,
				}),
		// A reload, or the owner's first sign-in to an OAuth server, changes the tools while the agent runs.
		onChange: (changed) => {
			approvals.regate(changed.gated, changed.destructive);
			// Before the agent is open, `open` installs them.
			if (running === undefined) return;
			running.install(changed.extension);
			running.install(approvals.extension);
		},
	});
	const managedMcp = configuredManagedMcp(config, entry);
	const approvals: Approvals = new Approvals({
		agent,
		...entry.approvals,
		delivery,
		onLog,
		now: options.now,
		setTimer: options.setTimer,
		...(users === undefined ? {} : { userOf: (id: unknown) => users.userName(id) }),
	});
	if (mcp !== undefined) approvals.regate(mcp.gated, mcp.destructive);
	const usage = new Usage({ budget: entry.budget, delivery, onLog });
	const routeJob = routeJobs(models, entry.modelPolicy, () => usage.over);
	const jobs = await resolveJobModels(models, agent.model, entry.models);
	const reviewer =
		entry.review === false
			? undefined
			: new Reviewer({ routeJob, model: jobs.reviewer, ...entry.review, agent, approvals, onLog });
	const helpers =
		entry.helpers === false
			? undefined
			: new Helpers({
					...entry.helpers,
					agent: agent.name,
					routed: !!entry.modelPolicy,
					generalModel: jobs.helpers,
					// Only the agent talks to its owner and keeps its schedule.
					exclude: [outbox.extension, routines.extension],
					onLog,
				});
	const limits = entry.limits === undefined ? undefined : new Limits(entry.limits, { onLog });
	const memory = configuredMemory(config, entry, approvals, options.now);
	const compaction = configuredCompaction(config, entry, onLog, jobs.compaction, routeJob);
	if (users !== undefined) memory?.useUsers(users);
	// Where the owner hears about approvals, a used-up budget and replies to the agent's emails.
	const ownerEmails = users === undefined ? (entry.email?.owners ?? []) : users.users.owners.flatMap((u) => u.email);
	const ownerChats =
		users === undefined ? (entry.telegram?.owners ?? []) : users.users.owners.flatMap((u) => u.telegram);
	const owner = ownerEmails[0]?.trim().toLowerCase();
	const sendEmail =
		entry.email?.send === undefined || owner === undefined
			? undefined
			: new SendEmail({ ...entry.email.send, owner: address(owner), delivery, approvals, onLog });
	// Users' own machines, with computerPerUser "vm": closed with the agent.
	const userEnvs: NonNullable<ReturnType<typeof configuredComputer>>[] = [];
	const perUserEnv =
		users === undefined
			? env
			: userComputers({
					users,
					computer: env,
					perUser: entry.computerPerUser ?? "account",
					build: (user) => {
						const own = configuredComputer(config, entry, agentTelemetry, `${agent.name}-${user}`);
						userEnvs.push(own);
						return own;
					},
				});

	const storage =
		typeof options.storage === "function"
			? await options.storage(agent.name)
			: (options.storage ?? (await openAgentStorage(config, agent.name)));
	// Read at every use: the thresholds follow the model the agent runs on now, which `redefine()` can change.
	const host = await AgentHost.open({
		modelPolicy: entry.modelPolicy,
		overBudget: () => usage.over,
		agent,
		storage,
		models,
		env: perUserEnv,
		settings: () => ({
			compaction: compaction?.settings((running?.agent ?? agent).model, models) ?? { enabled: false },
		}),
		onReport: options.onReport,
		now: options.now,
		setTimer: options.setTimer,
		telemetry: agentTelemetry,
		extensions: [
			...(users === undefined ? [] : [users.extension]),
			outbox.extension,
			routines.extension,
			delivery.extension,
			// Before the approval gates, which wrap the tools installed ahead of them.
			...(mcp === undefined ? [] : [mcp.extension]),
			// Closest to the tools, so the gates around them see placeholders, never values.
			...(secrets === undefined ? [] : [secrets.extension]),
			approvals.extension,
			...(reviewer === undefined ? [] : [reviewer.extension]),
			...(helpers?.extensions ?? []),
			...(sendEmail === undefined ? [] : [sendEmail.extension]),
			...(memory === undefined ? [] : [memory.extension]),
			...(compaction === undefined ? [] : [compaction.extension]),
			...(limits === undefined ? [] : [limits.extension]),
		],
	});
	running = host;
	limits?.attach(host);
	try {
		await users?.attach(host);
	} catch (error) {
		await host.close();
		throw error;
	}
	routines.attach(host.harness, host.root);
	delivery.attach(host);
	approvals.attach(host);
	reviewer?.attach(host);
	helpers?.attach(host);
	await sendEmail?.attach(host);
	await memory?.attach(host);
	compaction?.attach(host);
	await usage.attach(host, telemetry);
	const routerSettings = {
		...entry.router,
		outbox,
		refuseBackground: () =>
			usage.over ? "the agent's daily budget is used up; it takes background work tomorrow" : undefined,
	};
	const router: MessageRouter =
		users === undefined
			? new Router(host, routerSettings)
			: new UserRouters(
					users.users,
					new Map(
						users.users.list.map((user) => [
							user.name,
							new Router(host, {
								...routerSettings,
								conversation: users.conversation(user.name),
								refuse: () => users.refusal(user.name),
							}),
						]),
					),
				);
	const feedback =
		entry.feedback === false
			? undefined
			: new Feedback({
					...entry.feedback,
					routeJob,
					...(entry.feedback?.judge === undefined
						? {}
						: { judge: { model: jobs.feedbackJudge, ...entry.feedback.judge } }),
					agent: agent.name,
					models,
					budget: usage,
					onLog,
					now: options.now,
				});
	feedback?.attach(host);
	feedback?.watch({ router, approvals });
	// Turn routines count the answers to the first owner's messages: routines run in that conversation.
	routines.watch(router, host.root, (user) => user === undefined || user === users?.users.primary.name, onLog);
	let erasure: Erasure | undefined;
	let chats: Chats | undefined;
	let userAdmin: RuntimeUsers | undefined;
	let gym: GymEndpoint | undefined;
	let email: EmailChannel | undefined;
	let telegram: TelegramChannel | undefined;
	try {
		// Before any channel takes a message: what the last process took in is known again, and what it held is sent.
		if (users !== undefined && router instanceof UserRouters) {
			const local = (entry.computer ?? "local") === "local";
			const perUser = entry.computerPerUser ?? "account";
			erasure = new Erasure({
				host,
				storage,
				users,
				router,
				...(compaction === undefined ? {} : { outputs: join(config.storage, "outputs", agent.name) }),
				...(local ? { computerRoots: (user: string) => localRoots(config, agent.name, user, perUser) } : {}),
				kept: [
					...(memory === undefined ? [] : ["what the agent wrote to its memory from the conversation"]),
					...(local ? [] : ["the user's files on the agent's computer"]),
					...(mcp === undefined ? [] : ["the user's sign-ins to MCP servers"]),
					"telemetry and rollouts already exported, logs, and backups of the storage",
					"what the email and Telegram services hold of the messages",
				],
				...(entry.retention === undefined ? {} : { retention: entry.retention }),
				now: options.now,
				onLog,
			});
			// An erasure the last process was cut off in is finished before anything else reads the storage.
			await erasure.recover();
			userAdmin = new RuntimeUsers({
				host,
				users,
				router,
				erasure,
				newRouter: (name, conversation) =>
					new Router(host, { ...routerSettings, conversation, refuse: () => users.refusal(name) }),
				now: options.now,
				onLog,
			});
		}
		await router.restore();
		// The owner's chats beside the main one, each with a router of its own.
		chats = await Chats.open(host, {
			main: router instanceof UserRouters ? router.router() : (router as Router),
			router: routerSettings,
			...(users === undefined
				? {}
				: { adopt: (conversation, context) => users.shareWithOwner(conversation, context) }),
			storage,
			...(compaction === undefined ? {} : { outputs: join(config.storage, "outputs", agent.name) }),
			now: options.now,
			onLog,
		});
		await chats.restore();
		if (entry.email !== undefined) {
			email = new EmailChannel({
				...entry.email,
				router,
				...(users === undefined ? {} : { users }),
				outbox,
				delivery,
				approvals,
				sendEmail,
				feedback,
				agentName: agent.name,
				...options.sendgrid,
				...options.mailbox,
				onLog,
			});
		}
		if (entry.telegram !== undefined) {
			telegram = new TelegramChannel({
				...entry.telegram,
				router,
				...(users === undefined ? {} : { users }),
				outbox,
				delivery,
				approvals,
				feedback,
				...(several ? { path: `/v1/telegram/${agent.name}/webhook` } : {}),
				...options.telegram,
				onLog,
			});
		}
		await routines.sync(entry.routines ?? []);
		// The owner hears about a used-up budget where they hear about approvals.
		if (entry.email !== undefined && owner !== undefined) usage.notifyOn("email", { to: owner });
		if (entry.telegram !== undefined && ownerChats[0] !== undefined) {
			usage.notifyOn("telegram", { chatId: ownerChats[0], replyTo: null });
		}
		// Each run is a fresh copy of the agent as it runs now.
		if (gymSettings !== undefined) {
			gym = new GymEndpoint({ ...gymSettings, agent: () => host.agent, models, budget: usage, onLog });
		}
		feedback?.start();
		erasure?.start();
	} catch (error) {
		await erasure?.close();
		await feedback?.close();
		await chats?.close();
		await router.close();
		await usage.close();
		await email?.close();
		await telegram?.close();
		await host.close();
		await mcp?.close();
		throw error;
	}
	return {
		name: agent.name,
		host,
		router,
		chats: chats as Chats,
		users,
		routines,
		approvals,
		sendEmail,
		memory,
		compaction,
		reviewer,
		secrets,
		helpers,
		limits,
		mcp,
		managedMcp,
		email,
		telegram,
		usage,
		feedback,
		erasure,
		userAdmin,
		gym,
		env,
		userEnvs,
	};
}

/** Where a user's working directories are on a local computer, as `configuredComputer()` and `userComputers()` place them. */
function localRoots(config: ResolvedConfig, agent: string, user: string, perUser: string): string[] {
	const root = (name: string) =>
		config.agents === undefined ? join(config.storage, "computer") : join(config.storage, "computer", name);
	if (perUser === "account") return [join(root(agent), "accounts", accountOf(user))];
	return [root(perUser === "vm" ? `${agent}-${user}` : agent)];
}

/**
 * The models for a config, as `gbot serve` builds them: `gbotModels()` with the config's `providers`. Throws, before
 * any agent opens, when an agent's model does not exist or its provider has no key.
 */
export async function configuredModels(config: GbotConfig, onLog?: (line: string) => void): Promise<Models> {
	const uses = agentConfigs(config).flatMap((entry) => {
		const compiled = compilePolicy(entry, config.providers);
		return [...modelUses(compiled.entry), ...compiled.refs.map((ref) => ({ where: "modelPolicy", ref }))];
	});
	const models = await gbotModels({ providers: config.providers, refs: uses.map((use) => use.ref), onLog });
	await checkModels(models, uses);
	for (const entry of agentConfigs(config))
		checkComputerUse(models, compilePolicy(entry, config.providers, models).entry);
	return models;
}

/** Every model an agent's config names: its own and the ones it sets for its jobs. */
function modelUses(entry: AgentConfig): ModelUse[] {
	const name = entry.agent.name;
	const uses: ModelUse[] = [{ where: `agent ${name}`, ref: configuredAgent(entry).model }];
	for (const [job, ref] of Object.entries(entry.models ?? {}))
		uses.push({ where: `agent ${name} models.${job}`, ref });
	const add = (where: string, ref: ModelRef | null | undefined) => {
		if (ref !== undefined && ref !== null) uses.push({ where: `agent ${name} ${where}`, ref });
	};
	if (entry.review !== false) add("review.model", entry.review?.model);
	if (entry.compaction !== false) add("compaction.model", entry.compaction?.model);
	if (entry.feedback !== false) add("feedback.judge.model", entry.feedback?.judge?.model);
	if (entry.helpers !== false) {
		for (const [profile, settings] of Object.entries(entry.helpers?.profiles ?? {})) {
			add(`helpers.profiles.${profile}.model`, settings.model);
		}
	}
	return uses;
}

/** Computer use sends screenshots: refuse an agent that has it on a model that cannot read images. */
function checkComputerUse(models: Models, entry: AgentConfig): void {
	const agent = configuredAgent(entry);
	const tools = (agent.extensions ?? []).flatMap((extension) => extension.tools ?? []);
	if (!tools.some((tool) => tool.name === "left_click")) return;
	const model = models.getModel(agent.model.provider, agent.model.modelId);
	if (model !== undefined && !model.input.includes("image")) {
		throw new Error(
			`agent ${agent.name}: computer use needs a model that reads images, and ${agent.model.provider}/` +
				`${agent.model.modelId} does not (for your own server, set images: true on the model if it does)`,
		);
	}
}

/** Claude, with the key from `ANTHROPIC_API_KEY`. */
export function anthropicModels(): Models {
	const models = createModels();
	models.setProvider(anthropicProvider());
	return models;
}

/**
 * An offline model that answers every input with `echo: <the input>`, for trying gbot without an API key. Returns
 * the models and the model reference to give the agent.
 */
export function echoModels(): { models: Models; model: { provider: string; modelId: string } } {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const refill = () => {
		if (faux.getPendingResponseCount() === 0) {
			faux.appendResponses([(context) => fauxAssistantMessage(`echo: ${lastUserText(context.messages)}`)]);
		}
	};
	// Top the script up before every request, so it never runs out.
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					refill();
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Provider;
	const models = createModels();
	models.setProvider(provider);
	return { models, model: { provider: "faux", modelId: "faux-1" } };
}

function lastUserText(messages: readonly { role: string; content: unknown }[]): string {
	const content = messages.findLast((message) => message.role === "user")?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (block?.type === "text" ? block.text : "")).join("");
}

/** Parse `host:port`, or `[v6]:port`. */
export function hostPort(value: string, name: string): HostPort {
	const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
	const port = Number(match?.[3]);
	if (match === null || !Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`${name} wants host:port, such as 127.0.0.1:8080, not ${JSON.stringify(value)}`);
	}
	return { host: match[1] ?? match[2] ?? "", port };
}

/** An agent's storage as the config says: its Postgres schema with `postgres`, else `<storage>/<name>.sqlite`. */
export async function openAgentStorage(config: ResolvedConfig, agent: string): Promise<Storage> {
	if (config.postgres !== undefined) {
		return await openPostgres({
			url: config.postgres.url,
			schema: agentSchema(agent, config.postgres.schemaPrefix),
		});
	}
	return await openSqlite(join(config.storage, `${agent}.sqlite`));
}

/** Where an agent's storage is, for messages: its Postgres schema or its SQLite file. */
export function agentStorageName(config: ResolvedConfig, agent: string): string {
	return config.postgres === undefined
		? join(config.storage, `${agent}.sqlite`)
		: `Postgres schema ${agentSchema(agent, config.postgres.schemaPrefix)}`;
}

/**
 * Opens SQLite storage that only this process may use: one process owns a storage, and a second writer would corrupt
 * it. `<path>.lock` holds the owner's PID until `close()`; a lock whose process is gone (after kill -9) is taken over.
 * pi-durable is imported when needed, so that commands without storage do not print Node's warning that SQLite is
 * experimental.
 */
export async function openSqlite(path: string): Promise<Storage> {
	await mkdir(dirname(path), { recursive: true });
	const release = lockStorage(path);
	try {
		const { openNodeSqliteDatabase } = await import("@earendil-works/pi-durable/storage/sqlite/node");
		const { SqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite");
		const database = await openNodeSqliteDatabase(path);
		let storage: Awaited<ReturnType<typeof SqliteStorage.open>>;
		try {
			// A deleted row is overwritten with zeros in the file, so that what erasure removes cannot be read back.
			await database.exec("PRAGMA secure_delete = ON");
			storage = await SqliteStorage.open(database);
		} catch (error) {
			await database.close().catch(() => undefined);
			throw error;
		}
		registerDatabase(storage, database, "sqlite");
		const close = storage.close.bind(storage);
		storage.close = async (context) => {
			try {
				await close(context);
			} finally {
				release();
			}
		};
		return storage;
	} catch (error) {
		release();
		throw error;
	}
}

/** Takes `<path>.lock` for this process, or throws if a live process holds it. Returns the release. */
function lockStorage(path: string): () => void {
	const lock = `${path}.lock`;
	for (;;) {
		try {
			writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const pid = Number.parseInt(readFileSync(lock, "utf8"), 10);
		if (Number.isInteger(pid) && alive(pid)) {
			throw new Error(
				`${path} is in use by process ${pid}${pid === process.pid ? " (this one)" : ""}: one process owns a storage, ` +
					`so stop the other (gbot serve or gbot chat) first`,
			);
		}
		unlinkSync(lock); // its process is gone: take the lock over
	}
	if (heldLocks.size === 0) process.once("exit", releaseAll);
	heldLocks.add(lock);
	return () => {
		if (!heldLocks.delete(lock)) return;
		if (heldLocks.size === 0) process.off("exit", releaseAll);
		unlinkQuietly(lock);
	};
}

// A process that exits without close() leaves no lock behind; kill -9 does, and the next open takes it over.
const heldLocks = new Set<string>();
function releaseAll(): void {
	for (const lock of heldLocks) unlinkQuietly(lock);
}

function unlinkQuietly(path: string): void {
	try {
		unlinkSync(path);
	} catch {}
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
