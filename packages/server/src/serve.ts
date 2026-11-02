// `gbot serve` as a library: one agent, its router, the HTTP and WebSocket API, and optionally the live view.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { HarnessOptions, Storage } from "@earendil-works/pi-durable";
import { AgentHost } from "./agent-host.ts";
import { type ApiServer, startApiServer } from "./api.ts";
import { configuredAgent, configuredComputer, type ResolvedConfig } from "./config.ts";
import { EmailChannel } from "./email.ts";
import { Outbox, Router } from "./router.ts";
import { Routines } from "./routines.ts";
import { TelegramChannel } from "./telegram.ts";
import { type HostPort, startViewServer, type ViewServer } from "./view.ts";

export interface StartGbotOptions {
	/** The model catalog and credentials. Default: Anthropic, from `ANTHROPIC_API_KEY`. */
	readonly models?: Models;
	/** Default: SQLite at `<storage>/<agent name>.sqlite`. */
	readonly storage?: Storage;
	readonly onReport?: HarnessOptions["onReport"];
	/** The Harness clock, for tests on a fake clock. */
	readonly now?: HarnessOptions["now"];
	readonly setTimer?: HarnessOptions["setTimer"];
	/** Where the email channel sends mail; tests point it at a fake SendGrid. */
	readonly sendgrid?: { readonly apiBase?: string; readonly fetch?: typeof fetch };
	/** Where the Telegram channel calls the Bot API; tests point it at a fake. */
	readonly telegram?: { readonly apiBase?: string; readonly fetch?: typeof fetch };
	/** Lines worth logging, such as viewers of the live view. */
	readonly onLog?: (line: string) => void;
}

export interface Gbot {
	readonly host: AgentHost;
	readonly router: Router;
	readonly routines: Routines;
	readonly email?: EmailChannel;
	readonly telegram?: TelegramChannel;
	readonly api: ApiServer;
	readonly view?: ViewServer;
	/** Submit what the router holds, wait for it to be admitted, stop the API and the view, and close the agent. */
	close(): Promise<void>;
}

/**
 * Start a gbot server for a config: open the agent (finishing whatever a previous process left), and serve its API.
 * This is what `gbot serve` runs.
 */
export async function startGbot(config: ResolvedConfig, options: StartGbotOptions = {}): Promise<Gbot> {
	const agent = configuredAgent(config);
	await mkdir(config.storage, { recursive: true });
	const outbox = new Outbox();
	const routines = new Routines();
	const env = configuredComputer(config);
	const host = await AgentHost.open({
		agent,
		storage: options.storage ?? (await openSqlite(join(config.storage, `${agent.name}.sqlite`))),
		models: options.models ?? anthropicModels(),
		env,
		onReport: options.onReport,
		now: options.now,
		setTimer: options.setTimer,
		extensions: [outbox.extension, routines.extension],
	});
	routines.attach(host.harness, host.root);
	const router = new Router(host, { ...config.router, outbox });
	let api: ApiServer | undefined;
	let view: ViewServer | undefined;
	let email: EmailChannel | undefined;
	let telegram: TelegramChannel | undefined;
	try {
		if (config.email !== undefined) {
			email = new EmailChannel({
				...config.email,
				router,
				outbox,
				agentName: agent.name,
				...options.sendgrid,
				onLog: options.onLog,
			});
		}
		if (config.telegram !== undefined) {
			telegram = new TelegramChannel({
				...config.telegram,
				router,
				outbox,
				...options.telegram,
				onLog: options.onLog,
			});
		}
		await routines.sync(config.routines ?? []);
		api = await startApiServer({
			host,
			router,
			routines,
			webhooks: [email?.webhook, telegram?.webhook].filter((webhook) => webhook !== undefined),
			listen: hostPort(config.http?.listen ?? "127.0.0.1:8080", "http.listen"),
			token: config.http?.token ?? (process.env.GBOT_TOKEN || undefined),
		});
		await telegram?.register();
		if (config.view !== undefined) {
			view = await startViewServer({
				listen: hostPort(config.view.listen ?? "127.0.0.1:6080", "view.listen"),
				vnc: hostPort(config.view.vnc ?? "172.16.0.2:5900", "view.vnc"),
				control: config.view.control ?? false,
				token: config.view.token ?? (process.env.GBOT_VIEW_TOKEN || undefined),
				onLog: options.onLog,
			});
		}
	} catch (error) {
		await api?.close();
		await email?.close();
		await telegram?.close();
		await host.close();
		throw error;
	}
	const started = api;
	return {
		host,
		router,
		routines,
		email,
		telegram,
		api: started,
		view,
		close: async () => {
			await started.close();
			await view?.close();
			await router.close();
			await email?.close();
			await host.close();
			const closable = env as { close?: () => Promise<void> };
			if (typeof closable.close === "function") await closable.close();
		},
	};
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

/** Imported when needed, so that commands without storage do not print Node's warning that SQLite is experimental. */
export async function openSqlite(path: string): Promise<Storage> {
	const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
	return await openNodeSqliteStorage(path);
}
