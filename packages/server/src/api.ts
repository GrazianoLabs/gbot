// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The HTTP and WebSocket API of `gbot serve`. See "The gbot server" in docs/PROGRAMMERS_MANUAL.md.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { type WebSocket, WebSocketServer } from "ws";
import type { AgentHost } from "./agent-host.ts";
import type { ApprovalDecision, ApprovalRequest, Approvals } from "./approvals.ts";
import { type AuditActor, cleanActor } from "./audit.ts";
import { ChatError, type Chats, MAIN_CHAT } from "./chats.ts";
import type { Compaction } from "./compaction.ts";
import { validateDefinitionChange } from "./definition.ts";
import { type Erasure, ErasureRefused, UnknownUser } from "./erasure.ts";
import { type Feedback, type TurnRef, thumbs } from "./feedback.ts";
import { type GymEndpoint, GymError } from "./gym.ts";
import type { Helpers } from "./helpers.ts";
import { type ActivityFrame, type LiveFrame, watchLive } from "./live.ts";
import { Mcp } from "./mcp.ts";
import { type ManagedMcp, McpEntryError } from "./mcp-servers.ts";
import type { Memory } from "./memory.ts";
import { exportAgentRollouts, rolloutLines } from "./rollouts.ts";
import { MessageConflict, type MessageRouter, type RouterEvent } from "./router.ts";
import type { RoutineSpec, Routines } from "./routines.ts";
import { type RuntimeUsers, UserConflict } from "./runtime-users.ts";
import type { SendEmail } from "./send-email.ts";
import type { TelemetryContext } from "./telemetry.ts";
import type { Usage } from "./usage.ts";
import type { User, UserConversations } from "./users.ts";
import { VERSION } from "./version.ts";
import type { HostPort } from "./view.ts";

/** One agent the API serves. */
export interface ApiAgent {
	readonly host: AgentHost;
	readonly router: MessageRouter;
	/**
	 * Its chats, which serve `/chats` and the `chat` parameter of messages, `/transcript`, `/events` and `/rollouts`.
	 * Without them, there is only the main chat.
	 */
	readonly chats?: Chats;
	/**
	 * The agent's users, when the config has `users`: each user's `token` is let in too. An owner's token reaches every
	 * route of their agent; a member's or a guest's only messages, `/events` and `/transcript`, for their own
	 * conversation.
	 */
	readonly users?: UserConversations;
	/** Serves its `/routines` when given. */
	readonly routines?: Routines;
	/** Serves its `/approvals` when given. */
	readonly approvals?: Approvals;
	/** Serves its `/sent` when given. */
	readonly sendEmail?: SendEmail;
	/** Serves its `/memory` when given. */
	readonly memory?: Memory;
	/** Serves `POST /compact` when given. */
	readonly compaction?: Compaction;
	/** Serves its `/helpers` when given. */
	readonly helpers?: Helpers;
	/** Serves its `/usage` when given. */
	readonly usage?: Usage;
	/** Serves its `/feedback` when given. */
	readonly feedback?: Feedback;
	/** Serves `DELETE /users/<name>/conversation` when given. */
	readonly erasure?: Erasure;
	/** Serves `/users` and `/users/<name>` when given. */
	readonly userAdmin?: RuntimeUsers;
	/** Serves its `/gym/run` and `/gym/verify` when given. */
	readonly gym?: GymEndpoint;
	/** Serves `/oauth` (sign-ins to its OAuth MCP servers) when it has any, and `GET /mcp`. */
	readonly mcp?: Mcp;
	/** Serves `PUT` and `DELETE /mcp/servers/<name>` when given: the servers kept in the storage (`manageMcp`). */
	readonly managedMcp?: ManagedMcp;
}

export interface ApiServerOptions {
	/**
	 * The agents to serve. Each has its routes under `/v1/agents/<name>/`; with one agent they are also at `/v1/`.
	 * Default: the one agent of `host`, `router` and `routines`.
	 */
	readonly agents?: readonly ApiAgent[];
	readonly host?: AgentHost;
	readonly router?: MessageRouter;
	/**
	 * Routes that check their own credentials instead of the bearer token, such as a channel's webhook. Each gets
	 * the requests whose path is its `path` or starts with `<path>/`.
	 */
	readonly webhooks?: readonly Webhook[];
	/** Serves `/v1/routines` when given. */
	readonly routines?: Routines;
	/** Default `127.0.0.1:8080`. Port 0 picks a free port. */
	readonly listen?: Partial<HostPort>;
	/** The bearer token clients send. Default: 128 random bits. */
	readonly token?: string;
	/** The product this server runs as: `GET /v1/health` returns it and the dashboard shows it instead of gbot. */
	readonly product?: Product;
	/** Each request becomes a `gbot.http` span here, with its route and status. */
	readonly telemetry?: TelemetryContext;
	/** Serves `GET /metrics`, behind the bearer token, with this Prometheus text. */
	readonly metrics?: () => string;
	/**
	 * Restart the server in place, so a change to the agent's MCP servers takes effect. Called after the response is
	 * sent. Without it, such a change waits for the next start.
	 */
	readonly restart?: () => void;
}

/** A product built on gbot, such as an agent shipped as an app: its name and version, shown instead of gbot's. */
export interface Product {
	readonly name: string;
	readonly version?: string;
}

/** A route that checks its own credentials, such as a channel's webhook. */
export interface Webhook {
	readonly path: string;
	handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

export interface ApiServer {
	/** `http://host:port`, without the token. */
	readonly url: string;
	readonly host: string;
	readonly port: number;
	readonly token: string;
	/** Stop listening and disconnect every client. */
	close(): Promise<void>;
}

/** One line of the transcript as `GET /v1/transcript` returns it. */
export interface TranscriptItem {
	readonly entryId: EntryId;
	/**
	 * `user`: an input; `assistant`: the agent's text; `send_to_user`: a message the agent sent with the tool;
	 * `image`: with `?images=1` only, the last image (such as a screenshot) a tool returned before the agent spoke.
	 */
	readonly role: "user" | "assistant" | "send_to_user" | "image";
	/** The text; for an `image`, the name of the tool that returned it. */
	readonly text: string;
	/** For an `image`: the picture, base64, and how many images tools returned since the agent last spoke. */
	readonly image?: { readonly mimeType: string; readonly data: string; readonly count: number };
}

/** With `?images=1`, the transcript carries at most this many images, the newest. */
export const TRANSCRIPT_IMAGES = 20;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const MAX_BODY = 1024 * 1024;

/**
 * Serve the agent's API. Every route except `GET /v1/health` needs `Authorization: Bearer <token>`, the server's token
 * or a user's; the WebSocket at `/v1/events` also takes the token as `?token=`, since browsers cannot set its headers.
 */
export async function startApiServer(options: ApiServerOptions): Promise<ApiServer> {
	const token = options.token ?? randomBytes(16).toString("base64url");
	// When this server started: a client that asked for a restart waits for a later one.
	const startedAt = new Date().toISOString();
	if (token.length < 16) throw new Error("the API token must be at least 16 characters");
	const agents: readonly ApiAgent[] =
		options.agents ??
		(options.host !== undefined && options.router !== undefined
			? [{ host: options.host, router: options.router, routines: options.routines }]
			: []);
	if (agents.length === 0) throw new Error("the API needs at least one agent");
	const byName = new Map(agents.map((agent) => [agent.host.agent.name, agent]));
	const names = [...byName.keys()];

	/** The agent a path is for, and the path with `/v1/agents/<name>` cut to `/v1`. */
	function route(path: string): { agent: ApiAgent; path: string } | { error: string } {
		const scoped = /^\/v1\/agents\/([^/]+)(\/.*)$/.exec(path);
		if (scoped !== null) {
			const name = decodeURIComponent(scoped[1] ?? "");
			const agent = byName.get(name);
			return agent === undefined ? { error: `no agent ${name}` } : { agent, path: `/v1${scoped[2]}` };
		}
		if (agents.length === 1) return { agent: agents[0] as ApiAgent, path };
		return { error: `this server hosts ${names.join(", ")}: use /v1/agents/<name>${path.slice("/v1".length)}` };
	}
	const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });

	const telemetry = options.telemetry;
	const server = createServer((request, response) => {
		const respond = () =>
			handle(request, response).catch((error: unknown) => {
				if (!response.headersSent)
					json(response, 500, { error: error instanceof Error ? error.message : String(error) });
				else response.destroy();
			});
		if (telemetry === undefined) return void respond();
		void telemetry.startSpan(
			{
				name: "gbot.http",
				attributes: { "http.request.method": request.method ?? "", "http.route": routeOf(request) },
			},
			async (span) => {
				await respond();
				const status = response.statusCode;
				span.setAttributes({ "http.response.status_code": status });
				if (status >= 500)
					span.setStatus({ status: "error", error: { name: "HttpError", message: String(status) } });
				span.metrics
					?.counter("gbot.http.requests", { description: "API and webhook requests" })
					.add(1, { route: routeOf(request), status: String(status) });
			},
		);
	});

	/** A path with no IDs or secrets in it, for telemetry: a webhook's own path, else the first two segments. */
	function routeOf(request: IncomingMessage): string {
		const path = new URL(request.url ?? "/", "http://gbot").pathname;
		const webhook = options.webhooks?.find((c) => path === c.path || path.startsWith(`${c.path}/`));
		if (webhook !== undefined) return webhook.path;
		const unscoped = path.replace(/^\/v1\/agents\/[^/]+/, "/v1");
		return `/${unscoped.split("/").slice(1, 3).join("/")}`;
	}

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const url = new URL(request.url ?? "/", "http://gbot");
		if (request.method === "GET" && url.pathname === "/v1/health") {
			return json(response, 200, {
				ok: true,
				version: VERSION,
				...(options.product === undefined ? {} : { product: options.product }),
				...(agents.length === 1 ? { agent: names[0] } : {}),
				agents: names,
			});
		}
		if (request.method === "GET" && (url.pathname === "/dashboard" || url.pathname === "/dashboard/")) {
			// The page holds no data: it asks for a token and reads everything through the API below.
			return page(response, "text/html; charset=utf-8", "dashboard.html");
		}
		if (request.method === "GET" && url.pathname === "/dashboard.js") {
			return page(response, "text/javascript; charset=utf-8", "dashboard.js");
		}
		if (request.method === "GET" && url.pathname === "/markdown.js") {
			return page(response, "text/javascript; charset=utf-8", "markdown.js");
		}
		const webhook = options.webhooks?.find(
			(candidate) => url.pathname === candidate.path || url.pathname.startsWith(`${candidate.path}/`),
		);
		if (webhook !== undefined) return webhook.handle(request, response);
		const given = bearer(request);
		const user = sameToken(given, token) ? undefined : userOf(given, url.pathname);
		if (user === null) return json(response, 401, { error: "missing or wrong bearer token" });
		if (user !== undefined) return handleUser(request, response, url, user);
		if (request.method === "GET" && url.pathname === "/v1/agents") return json(response, 200, { agents: names });
		if (options.metrics !== undefined && request.method === "GET" && url.pathname === "/metrics") {
			response.writeHead(200, { "content-type": "text/plain; version=0.0.4", "cache-control": "no-store" });
			response.end(options.metrics());
			return;
		}
		const routed = route(url.pathname);
		if ("error" in routed) return json(response, 404, { error: routed.error });
		return handleAgent(request, response, url, routed.agent, routed.path);
	}

	/**
	 * Who a token other than the server's belongs to: a user of the agent the path is for, or `null` for nobody. Only an
	 * agent's own routes take a user's token.
	 */
	function userOf(
		given: string | null | undefined,
		pathname: string,
	): { agent: ApiAgent; path: string; user: User } | null {
		if (typeof given !== "string" || given === "") return null;
		const routed = route(pathname);
		if ("error" in routed) return null;
		const user = routed.agent.users?.users.byToken(given);
		return user === undefined ? null : { ...routed, user };
	}

	/** A request with a user's token: an owner's reaches the agent's routes, with messages going to their conversation. */
	async function handleUser(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		caller: { agent: ApiAgent; path: string; user: User },
	): Promise<void> {
		const { agent, path, user } = caller;
		const own =
			path === "/v1/messages" ||
			path.startsWith("/v1/messages/") ||
			path === "/v1/transcript" ||
			// The requests they may decide, as an approver.
			path === "/v1/approvals" ||
			path.startsWith("/v1/approvals/") ||
			// Their own sign-ins to OAuth MCP servers.
			path.startsWith("/v1/oauth/");
		if (!own && user.role !== "owner") {
			return json(response, 403, { error: `${user.name} (${user.role}) may only send messages and read their own` });
		}
		return handleAgent(request, response, url, agent, path, user);
	}

	/** Who an API request acts as, for the audit trail: the token's holder, and whom the caller says it acts for. */
	function actorOf(request: IncomingMessage, user: User | undefined): AuditActor {
		const onBehalfOf = cleanActor(request.headers["x-gbot-actor"]);
		return {
			actor: user === undefined ? "server" : `user:${user.name}`,
			...(onBehalfOf === undefined ? {} : { onBehalfOf }),
		};
	}

	/** `GET /v1/mcp`, and with `manageMcp` `PUT` and `DELETE /v1/mcp/servers/<name>`. */
	async function handleMcp(request: IncomingMessage, response: ServerResponse, path: string, agent: ApiAgent) {
		const { mcp, managedMcp } = agent;
		if (mcp === undefined && managedMcp === undefined) {
			return json(response, 404, { error: `no route ${request.method} ${path}: the agent has no MCP servers` });
		}
		if (request.method === "GET" && path === "/v1/mcp") {
			return json(response, 200, {
				...(await mcpStatus(mcp, managedMcp, options.restart !== undefined)),
				// The MCP tools the owner always allows: their calls run without asking.
				...(agent.approvals === undefined
					? {}
					: {
							alwaysAllowed: (await agent.approvals.alwaysAllowed()).filter((rule) =>
								rule.tool.startsWith("mcp__"),
							),
						}),
				startedAt,
			});
		}
		// A change to the kept list: the servers it names connect again and the tools change in place, without a restart.
		const apply = async (name: string) => {
			if (mcp !== undefined) {
				await mcp.reload([name]);
				return { reloaded: true, restarting: false };
			}
			if (options.restart === undefined) return { reloaded: false, restarting: false };
			setTimeout(() => options.restart?.(), 50);
			return { reloaded: false, restarting: true };
		};
		if (request.method === "POST" && path === "/v1/mcp/reload") {
			if (mcp === undefined) return json(response, 404, { error: "the agent has no MCP servers" });
			let names: string[] | undefined;
			try {
				const text = await readBody(request);
				const body = text.trim() === "" ? {} : (JSON.parse(text) as { servers?: unknown });
				if (body.servers !== undefined) {
					if (!Array.isArray(body.servers) || body.servers.some((name) => typeof name !== "string")) {
						return json(response, 400, { error: "servers must be a list of server names" });
					}
					names = body.servers as string[];
				}
			} catch (error) {
				return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
			}
			const unknown = (names ?? []).filter((name) => !(name in mcp.servers) && !(name in mcp.status));
			if (unknown.length > 0) return json(response, 404, { error: `no MCP server ${unknown.join(", ")}` });
			await mcp.reload(names);
			return json(response, 200, {
				reloaded: names ?? "all",
				...(await mcpStatus(mcp, managedMcp, options.restart !== undefined)),
			});
		}
		const action = /^\/v1\/mcp\/servers\/([^/]+)\/(reload|disable|enable)$/.exec(path);
		if (action !== null && request.method === "POST") {
			const name = decodeURIComponent(action[1] as string);
			const verb = action[2] as "reload" | "disable" | "enable";
			const known =
				(mcp !== undefined && (name in mcp.servers || name in mcp.status)) ||
				(managedMcp !== undefined && name in (await managedMcp.entries()));
			if (!known) return json(response, 404, { error: `no MCP server ${name}` });
			if (verb === "reload") {
				if (mcp === undefined) return json(response, 404, { error: "the agent has no MCP servers running" });
				if (mcp.isDisabled(name)) return json(response, 409, { error: `${name} is disabled; enable it first` });
				await mcp.reload([name]);
			} else {
				if (managedMcp === undefined) {
					return json(response, 404, {
						error: `no route POST ${path}: switching servers off needs manageMcp (it is off)`,
					});
				}
				const changed = await managedMcp.setEnabled(name, verb === "enable");
				const applied = changed ? await apply(name) : {};
				if ("restarting" in applied && applied.restarting) return json(response, 200, { changed, ...applied });
				const shown = (await mcpStatus(mcp, managedMcp, options.restart !== undefined)).servers.find(
					(server) => server.name === name,
				);
				return json(response, 200, { server: shown, changed });
			}
			const shown = (await mcpStatus(mcp, managedMcp, options.restart !== undefined)).servers.find(
				(server) => server.name === name,
			);
			return json(response, 200, { server: shown });
		}
		const match = /^\/v1\/mcp\/servers\/([^/]+)$/.exec(path);
		if (match === null || (request.method !== "PUT" && request.method !== "DELETE")) {
			return json(response, 404, {
				error:
					"use GET /v1/mcp, POST /v1/mcp/reload, PUT or DELETE /v1/mcp/servers/<name>, " +
					"or POST /v1/mcp/servers/<name>/reload, /disable or /enable",
			});
		}
		if (managedMcp === undefined) {
			return json(response, 404, {
				error: `no route ${request.method} ${path}: the agent's MCP servers are set in its config (manageMcp is off)`,
			});
		}
		const name = decodeURIComponent(match[1] as string);
		const fromConfig = mcp !== undefined && name in mcp.servers && !mcp.isAdded(name);
		if (fromConfig) {
			return json(response, 409, { error: `${name} is set in the config file; change it there` });
		}
		if (request.method === "DELETE") {
			if (!(await managedMcp.remove(name))) return json(response, 404, { error: `no MCP server ${name}` });
			// A server added again later under the same name asks again.
			await agent.approvals?.revoke(`mcp__${name}__*`);
			return json(response, 200, { removed: name, ...(await apply(name)) });
		}
		let body: unknown;
		try {
			body = JSON.parse(await readBody(request));
		} catch (error) {
			return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
		}
		const test = (body as { test?: unknown } | null)?.test !== false;
		if (typeof body === "object" && body !== null) delete (body as { test?: unknown }).test;
		try {
			const entry = await managedMcp.put(name, body);
			const loaded = await managedMcp.load();
			const settings = loaded.servers[name];
			let tested: { test?: { ok: boolean; tools?: string[]; error?: string; signIn?: true } } = {};
			if (settings === undefined) tested = { test: { ok: false, error: loaded.problems[name] ?? "not loaded" } };
			else if (test) {
				const checked = await Mcp.test(name, settings);
				tested = checked.ok
					? { test: { ok: true, tools: checked.tools.map((tool) => tool.name) } }
					: { test: { ok: false, error: checked.error, ...(checked.signIn ? { signIn: true as const } : {}) } };
			}
			const applied = await apply(name);
			const shown = (await managedMcp.list()).find((server) => server.name === name) ?? { name, ...entry };
			const running = mcp?.status[name];
			return json(response, 200, {
				server: shown,
				...tested,
				...applied,
				...(running === undefined ? {} : { state: running.state, tools: running.tools }),
			});
		} catch (error) {
			if (error instanceof McpEntryError) return json(response, 400, { error: error.message });
			throw error;
		}
	}

	async function handleAgent(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		agent: ApiAgent,
		path: string,
		user?: User,
	): Promise<void> {
		const { host, router, routines, approvals, sendEmail, memory, compaction, helpers, usage, feedback, gym } = agent;
		const users = agent.users;
		const chats = agent.chats;

		if (path === "/v1/chats" || path.startsWith("/v1/chats/")) {
			if (chats === undefined) return json(response, 404, { error: `no route ${request.method} ${path}` });
			if (!mayChat(agent, user)) return json(response, 403, { error: CHATS_OWNER });
			if (request.method === "GET" && path === "/v1/chats") return json(response, 200, { chats: chats.list() });
			const one = /^\/v1\/chats\/([^/]+)$/.exec(path);
			if (request.method === "GET" && one !== null) {
				const id = decodeURIComponent(one[1] as string);
				const chat = chats.get(id);
				return chat === undefined ? json(response, 404, { error: `no chat ${id}` }) : json(response, 200, chat);
			}
			if (request.method === "DELETE" && one !== null) {
				const id = decodeURIComponent(one[1] as string);
				try {
					return json(response, 200, { deleted: await chats.delete(id) });
				} catch (error) {
					if (error instanceof ChatError) {
						return json(response, /^no chat/.test(error.message) ? 404 : 400, { error: error.message });
					}
					throw error;
				}
			}
			if ((request.method === "POST" && path === "/v1/chats") || (request.method === "PATCH" && one !== null)) {
				let body: { title?: unknown } = {};
				try {
					const text = await readBody(request);
					if (text.trim() !== "") body = JSON.parse(text) as typeof body;
				} catch (error) {
					return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
				}
				if (body.title !== undefined && typeof body.title !== "string") {
					return json(response, 400, { error: "`title` must be a string" });
				}
				try {
					if (one === null) return json(response, 201, await chats.create(body.title));
					const id = decodeURIComponent(one[1] as string);
					return json(response, 200, await chats.rename(id, String(body.title ?? "")));
				} catch (error) {
					if (error instanceof ChatError) {
						return json(response, /^no chat/.test(error.message) ? 404 : 400, { error: error.message });
					}
					throw error;
				}
			}
			return json(response, 404, { error: "use GET or POST /v1/chats, GET, PATCH or DELETE /v1/chats/<id>" });
		}

		const mcp = agent.mcp;
		if (path === "/v1/mcp" || path.startsWith("/v1/mcp/")) {
			return handleMcp(request, response, path, agent);
		}
		if (mcp !== undefined && mcp.oauthServers.length > 0 && (path === "/v1/oauth" || path.startsWith("/v1/oauth/"))) {
			if (request.method === "GET" && path === "/v1/oauth") {
				return json(response, 200, { servers: mcp.oauthServers, signedIn: await mcp.signedIn() });
			}
			const match = /^\/v1\/oauth\/([^/]+)\/sign-in$/.exec(path);
			if (request.method === "POST" && match !== null) {
				const server = decodeURIComponent(match[1] as string);
				if (!mcp.oauthServers.includes(server)) return json(response, 404, { error: `no OAuth server ${server}` });
				const name = user?.name ?? users?.users.primary.name ?? "owner";
				try {
					const link = await mcp.signInLink(server, name);
					return json(
						response,
						200,
						link === undefined ? { signedIn: true } : { signedIn: false, link: link.href },
					);
				} catch (error) {
					return json(response, 502, { error: (error as Error).message });
				}
			}
			return json(response, 404, { error: "use GET /v1/oauth or POST /v1/oauth/<server>/sign-in" });
		}

		if (request.method === "POST" && path === "/v1/messages") {
			let body: { text?: unknown; id?: unknown; wait?: unknown; user?: unknown; chat?: unknown };
			try {
				body = JSON.parse(await readBody(request)) as typeof body;
			} catch (error) {
				return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
			}
			// The server's token may write as any user: an application in front of the agent speaks for its customers.
			let as = user?.name;
			if (body.user !== undefined) {
				if (user !== undefined && body.user !== user.name) {
					return json(response, 403, { error: "only the server's token may send a message as another user" });
				}
				if (typeof body.user !== "string" || users?.users.get(body.user) === undefined) {
					return json(response, 404, { error: `no user ${String(body.user)}` });
				}
				as = body.user;
			}
			if (typeof body.text !== "string" || body.text.trim() === "") {
				return json(response, 400, { error: "`text` must be a non-empty string" });
			}
			if (body.id !== undefined && (typeof body.id !== "string" || body.id === "")) {
				return json(response, 400, { error: "`id` must be a non-empty string" });
			}
			const chat = chatFor(agent, user, body.chat);
			if ("error" in chat) return json(response, chat.status, { error: chat.error });
			if (chat.router !== undefined && as !== undefined && as !== users?.users.primary.name) {
				return json(response, 403, { error: CHATS_OWNER });
			}
			const target = chat.router ?? router;
			let id: string;
			try {
				id = target.accept({
					channel: "http",
					id: body.id,
					text: body.text,
					...(as === undefined ? {} : { user: as }),
				});
			} catch (error) {
				if (error instanceof MessageConflict) return json(response, 409, { id: error.id, error: error.message });
				// The chat was deleted after the request named it.
				if (chat.id !== undefined && chats?.get(chat.id) === undefined) {
					return json(response, 404, { error: `no chat ${chat.id}` });
				}
				throw error;
			}
			if (chat.id !== undefined) await chats?.touch(chat.id, body.text);
			if (body.wait === true || url.searchParams.get("wait") === "true") {
				return json(response, 200, await target.wait(id));
			}
			// A 202 means the message survives a restart, so the client may stop retrying.
			const logged = await target.logged(id);
			return logged?.status === "unanswered" ? json(response, 503, logged) : json(response, 202, logged);
		}

		const message = /^\/v1\/messages\/([^/]+)$/.exec(path);
		if (request.method === "GET" && message !== null) {
			const id = decodeURIComponent(message[1] ?? "");
			// A user sees only their own messages.
			// A message of a chat beside the main one: that chat's router took it in.
			const asked = url.searchParams.get("chat");
			const chat = chatFor(agent, user, asked ?? (mayChat(agent, user) ? chats?.of(id) : undefined));
			if ("error" in chat) return json(response, chat.status, { error: chat.error });
			if (chat.router === undefined && user !== undefined && router.userOf?.(id) !== user.name) {
				return json(response, 404, { error: `no message ${id}` });
			}
			const target = chat.router ?? router;
			const status = url.searchParams.get("wait") === "true" ? await target.wait(id) : target.status(id);
			return status === undefined ? json(response, 404, { error: `no message ${id}` }) : json(response, 200, status);
		}

		if (routines !== undefined && path === "/v1/routines") {
			if (request.method === "GET") return json(response, 200, { routines: await routines.list() });
			if (request.method === "POST") {
				let spec: RoutineSpec;
				try {
					spec = JSON.parse(await readBody(request)) as RoutineSpec;
				} catch (error) {
					return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
				}
				try {
					return json(response, 201, await routines.create(spec, "agent"));
				} catch (error) {
					return json(response, 400, { error: (error as Error).message });
				}
			}
		}
		const routine = /^\/v1\/routines\/([^/]+)$/.exec(path);
		if (routines !== undefined && request.method === "DELETE" && routine !== null) {
			const name = decodeURIComponent(routine[1] ?? "");
			return (await routines.delete(name))
				? json(response, 200, { deleted: name })
				: json(response, 404, { error: `no routine ${name}` });
		}

		const owner = user === undefined || user.role === "owner";
		if (approvals !== undefined && request.method === "GET" && path === "/v1/approvals") {
			const all = await approvals.list();
			return json(response, 200, {
				approvals: user === undefined ? all : all.filter((found) => approvals.mayDecide(found, user)),
				...(owner ? { alwaysAllowed: await approvals.alwaysAllowed() } : {}),
			});
		}
		// The tools the owner always allows, and revoking one (or a prefix ending in `*`) so its calls ask again.
		if (approvals !== undefined && (path === "/v1/approvals/always" || path.startsWith("/v1/approvals/always/"))) {
			if (!owner) return json(response, 403, { error: "only an owner manages always-allowed tools" });
			if (request.method === "GET" && path === "/v1/approvals/always") {
				return json(response, 200, { alwaysAllowed: await approvals.alwaysAllowed() });
			}
			const tool = decodeURIComponent(path.slice("/v1/approvals/always/".length));
			if (request.method === "DELETE" && tool !== "" && !path.endsWith("/always")) {
				const revoked = await approvals.revoke(tool);
				return revoked.length === 0
					? json(response, 404, { error: `${tool} is not always allowed` })
					: json(response, 200, { revoked });
			}
			return json(response, 404, { error: "use GET /v1/approvals/always or DELETE /v1/approvals/always/<tool>" });
		}
		const approval = /^\/v1\/approvals\/([^/]+)$/.exec(path);
		if (approvals !== undefined && approval !== null) {
			const code = decodeURIComponent(approval[1] ?? "");
			if (user !== undefined && user.role !== "owner") {
				const found = await approvals.get(code);
				if (found === undefined || !approvals.mayDecide(found, user)) {
					return json(response, 404, { error: `no request ${code}` });
				}
			}
			if (request.method === "GET") {
				const found = await approvals.get(code);
				return found === undefined
					? json(response, 404, { error: `no request ${code}` })
					: json(response, 200, found);
			}
			if (request.method === "POST") {
				let body: { decision?: unknown };
				try {
					body = JSON.parse(await readBody(request)) as typeof body;
				} catch (error) {
					return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
				}
				if (!["approve", "deny", "task", "always"].includes(body.decision as string)) {
					return json(response, 400, { error: '`decision` must be "approve", "deny", "task" or "always"' });
				}
				if ((body.decision === "always" || body.decision === "task") && !owner) {
					return json(response, 403, { error: "only an owner can allow a tool beyond one call" });
				}
				const result = await approvals.decide(code, body.decision as ApprovalDecision, "api");
				if (result.ok) {
					const also = result.also?.map((other) => other.code) ?? [];
					return json(response, 200, also.length === 0 ? result.request : { ...result.request, also });
				}
				return json(response, result.request === undefined ? 404 : 409, {
					error: result.reason,
					...(result.request === undefined ? {} : { request: result.request }),
				});
			}
		}

		if (helpers !== undefined && request.method === "GET" && path === "/v1/helpers") {
			return json(response, 200, { helpers: await helpers.list() });
		}
		if (helpers !== undefined && request.method === "GET" && path.startsWith("/v1/helpers/")) {
			const name = decodeURIComponent(path.slice("/v1/helpers/".length));
			const info = (await helpers.list()).find((helper) => helper.name === name);
			const conversation = info === undefined ? undefined : await helpers.conversation(name);
			if (info === undefined || conversation === undefined)
				return json(response, 404, { error: `no helper ${name}` });
			return json(response, 200, { ...info, items: await conversationTranscript(conversation) });
		}

		if (sendEmail !== undefined && request.method === "GET" && path === "/v1/sent") {
			return json(response, 200, { sent: await sendEmail.list() });
		}

		if (memory !== undefined && path.startsWith("/v1/memory")) {
			if (request.method === "GET" && path === "/v1/memory") {
				const core = await memory.core();
				const notes = await memory.notes();
				return json(response, 200, {
					profile: core.profile,
					logs: core.logs,
					scratchpad: core.scratch,
					notes: Object.entries(notes).map(([id, note]) => ({ id, title: note.title, updatedAt: note.updatedAt })),
					skills: memory.listSkills().map(({ name, description, source, files }) => ({
						name,
						description,
						source,
						files,
					})),
					deletedSkills: await memory.deletedSkills(),
					skillUse: await memory.skillUse(),
				});
			}
			if (request.method === "PUT" && path === "/v1/memory/profile") {
				let body: { text?: unknown };
				try {
					body = JSON.parse(await readBody(request)) as typeof body;
				} catch (error) {
					return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
				}
				if (typeof body.text !== "string") return json(response, 400, { error: "`text` must be a string" });
				try {
					await memory.setProfile(body.text);
				} catch (error) {
					return json(response, 400, { error: (error as Error).message });
				}
				return json(response, 200, { profile: body.text.trim() });
			}
			if (request.method === "GET" && path === "/v1/memory/search") {
				return json(response, 200, { hits: await memory.search(url.searchParams.get("q") ?? "") });
			}
			const history = /^\/v1\/memory\/skills\/([^/]+)\/(history|restore|pin)$/.exec(path);
			if (history !== null) {
				const name = decodeURIComponent(history[1] ?? "");
				if (request.method === "PUT" && history[2] === "pin") {
					let body: { pinned?: unknown };
					try {
						body = JSON.parse(await readBody(request)) as typeof body;
					} catch (error) {
						return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
					}
					if (typeof body.pinned !== "boolean")
						return json(response, 400, { error: "`pinned` must be true or false" });
					return (await memory.pinSkill(name, body.pinned))
						? json(response, 200, { name, pinned: body.pinned })
						: json(response, 404, { error: `no skill ${name}` });
				}
				if (request.method === "GET" && history[2] === "history") {
					return json(response, 200, { name, versions: await memory.skillHistory(name) });
				}
				if (request.method === "POST" && history[2] === "restore") {
					let body: { version?: unknown };
					try {
						body = JSON.parse(await readBody(request)) as typeof body;
					} catch (error) {
						return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
					}
					if (typeof body.version !== "string")
						return json(response, 400, { error: "`version` must be a string" });
					try {
						return (await memory.restoreSkill(name, body.version))
							? json(response, 200, { restored: name, version: body.version })
							: json(response, 404, { error: `skill ${name} has no version ${body.version}` });
					} catch (error) {
						return json(response, 409, { error: (error as Error).message });
					}
				}
			}
			const skill = /^\/v1\/memory\/skills\/([^/]+)$/.exec(path);
			if (skill !== null && (request.method === "GET" || request.method === "DELETE")) {
				const name = decodeURIComponent(skill[1] ?? "");
				const found = memory.getSkill(name);
				if (found === undefined) return json(response, 404, { error: `no skill ${name}` });
				if (request.method === "GET") {
					const { name: skillName, description, source, body, files } = found;
					return json(response, 200, { name: skillName, description, source, body, files });
				}
				if (found.source !== "agent") {
					return json(response, 409, {
						error: `${name} is a skill from the config's directories; remove it there`,
					});
				}
				await memory.deleteSkill(name);
				return json(response, 200, { deleted: name });
			}
			const note = /^\/v1\/memory\/notes\/([^/]+)$/.exec(path);
			if (request.method === "GET" && note !== null) {
				const id = decodeURIComponent(note[1] ?? "");
				const found = (await memory.notes())[id];
				return found === undefined
					? json(response, 404, { error: `no note ${id}` })
					: json(response, 200, { id, ...found });
			}
		}

		if (compaction !== undefined && request.method === "POST" && path === "/v1/compact") {
			let body: { instructions?: unknown } = {};
			try {
				const text = await readBody(request);
				if (text.trim() !== "") body = JSON.parse(text) as typeof body;
			} catch (error) {
				return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
			}
			if (body.instructions !== undefined && typeof body.instructions !== "string") {
				return json(response, 400, { error: "`instructions` must be a string" });
			}
			const taskId = await compaction.compact(body.instructions, BACKGROUND_CONTEXT);
			return json(response, 202, { taskId });
		}

		if (request.method === "GET" && path === "/v1/rollouts") {
			const time = (name: string) => {
				const value = url.searchParams.get(name);
				if (value === null) return undefined;
				const date = new Date(value);
				return Number.isNaN(date.getTime()) ? null : date;
			};
			const since = time("since");
			const until = time("until");
			if (since === null || until === null) {
				return json(response, 400, { error: "`since` and `until` must be dates or ISO times" });
			}
			const only = url.searchParams.get("user") ?? undefined;
			const excluded = url.searchParams.getAll("exclude_user").flatMap((value) => value.split(","));
			const result = await exportAgentRollouts(host.harness, host.root, {
				agent: host.agent.name,
				definitions: host.definitions,
				...(users === undefined ? {} : { users: users.list }),
				...(only === undefined ? {} : { user: only }),
				...(excluded.length === 0 ? {} : { excludeUsers: excluded }),
				...(chats === undefined
					? {}
					: {
							chats: chats.conversations().map((chat) => ({
								...chat,
								...(users === undefined ? {} : { user: users.users.primary.name }),
							})),
						}),
				...(url.searchParams.get("chat") === null ? {} : { chat: url.searchParams.get("chat") as string }),
				since,
				until,
				dropEmailBodies: url.searchParams.get("email_bodies") === "drop",
			});
			response.writeHead(200, {
				"content-type": "application/x-ndjson",
				"cache-control": "no-store",
				"x-gbot-skipped": String(result.skipped),
			});
			response.end(rolloutLines(result.rollouts));
			return;
		}

		if (gym !== undefined && (path === "/v1/gym/run" || path === "/v1/gym/verify")) {
			if (request.method !== "POST") return json(response, 405, { error: "POST only" });
			const text = await readBody(request);
			try {
				if (path === "/v1/gym/verify") {
					const passed = await gym.verify(text);
					response.writeHead(passed.status, { "content-type": "application/json" });
					response.end(passed.body);
					return;
				}
				let line: Record<string, unknown>;
				try {
					line = JSON.parse(text) as Record<string, unknown>;
				} catch (error) {
					return json(response, 400, { error: `the body must be a Gym input line: ${(error as Error).message}` });
				}
				return json(response, 200, await gym.run(line));
			} catch (error) {
				return json(response, error instanceof GymError ? 400 : 502, { error: (error as Error).message });
			}
		}

		if (feedback !== undefined && path === "/v1/feedback") {
			if (request.method === "GET") return json(response, 200, { turns: await feedback.list() });
			if (request.method !== "POST") return json(response, 405, { error: "GET or POST" });
			let body: { message?: unknown; entry?: unknown; score?: unknown; note?: unknown };
			try {
				body = JSON.parse((await readBody(request)) || "{}") as typeof body;
			} catch (error) {
				return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
			}
			const score =
				typeof body.score === "number"
					? body.score
					: typeof body.score === "string"
						? (thumbs(body.score) ?? Number.NaN)
						: Number.NaN;
			if (!(score >= 0 && score <= 1)) {
				return json(response, 400, { error: "`score` must be from 0 to 1, or `good`, `bad`, `+1`, `-1`" });
			}
			let ref: TurnRef;
			if (typeof body.message === "string" && body.message !== "") ref = { message: body.message };
			else if (Number.isSafeInteger(body.entry)) ref = { entry: body.entry as number };
			else return json(response, 400, { error: "give `message` (a message ID) or `entry` (an entry ID)" });
			if (body.note !== undefined && typeof body.note !== "string") {
				return json(response, 400, { error: "`note` must be a string" });
			}
			const signal = await feedback.record(ref, {
				score,
				source: "api",
				...(body.note === undefined ? {} : { note: body.note as string }),
			});
			return json(response, 200, { ref, signal });
		}

		if (path === "/v1/definition") {
			if (request.method === "GET") return json(response, 200, host.definition);
			if (request.method === "DELETE") return json(response, 200, await host.redefine(null, actorOf(request, user)));
			if (request.method !== "PUT") return json(response, 405, { error: "GET, PUT or DELETE" });
			let body: unknown;
			try {
				body = JSON.parse(await readBody(request));
			} catch (error) {
				return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
			}
			try {
				validateDefinitionChange(body);
				return json(response, 200, await host.redefine(body, actorOf(request, user)));
			} catch (error) {
				return json(response, 400, { error: (error as Error).message });
			}
		}

		if (request.method === "GET" && path === "/v1/audit") {
			const after = Number(url.searchParams.get("after") ?? 0);
			const limit = Number(url.searchParams.get("limit") ?? 200);
			if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
				return json(response, 400, { error: "after must be 0 or more, and limit from 1 to 1000" });
			}
			return json(response, 200, {
				events: await host.audit.events({ after, limit }),
				head: await host.audit.head(),
			});
		}
		if (request.method === "GET" && path === "/v1/audit/verify") {
			return json(response, 200, await host.audit.verify());
		}

		const erased = /^\/v1\/users\/([^/]+)\/conversation$/.exec(path);
		if (erased !== null) {
			if (request.method !== "DELETE") return json(response, 405, { error: "DELETE" });
			if (agent.erasure === undefined) return json(response, 404, { error: "this agent has no `users`" });
			try {
				const name = decodeURIComponent(erased[1] as string);
				return json(response, 200, await agent.erasure.erase(name, "request", actorOf(request, user)));
			} catch (error) {
				if (error instanceof UnknownUser) return json(response, 404, { error: error.message });
				if (error instanceof ErasureRefused) return json(response, 409, { error: error.message });
				throw error;
			}
		}

		const named = /^\/v1\/users(?:\/([^/]+))?$/.exec(path);
		if (named !== null) {
			const admin = agent.userAdmin;
			if (admin === undefined) return json(response, 404, { error: "this agent has no `users`" });
			if (named[1] === undefined) {
				if (request.method !== "GET") return json(response, 405, { error: "GET" });
				return json(response, 200, { users: admin.list() });
			}
			const name = decodeURIComponent(named[1]);
			if (request.method === "GET") {
				const found = admin.get(name);
				return found === undefined ? json(response, 404, { error: `no user ${name}` }) : json(response, 200, found);
			}
			if (request.method !== "PUT" && request.method !== "DELETE") {
				return json(response, 405, { error: "GET, PUT or DELETE" });
			}
			// Who may talk to the agent is the application's to say, with the server's token; not a user's, an owner's
			// included.
			if (user !== undefined) {
				return json(response, 403, { error: "only the server's token may make, change or remove users" });
			}
			try {
				if (request.method === "DELETE")
					return json(response, 200, await admin.remove(name, actorOf(request, user)));
				let change: unknown;
				try {
					const text = await readBody(request);
					change = text.trim() === "" ? {} : JSON.parse(text);
				} catch (error) {
					return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
				}
				const result = await admin.put(name, change as never, actorOf(request, user));
				return json(response, result.created ? 201 : 200, result.user);
			} catch (error) {
				if (error instanceof UnknownUser) return json(response, 404, { error: error.message });
				if (error instanceof ErasureRefused || error instanceof UserConflict) {
					return json(response, 409, { error: error.message });
				}
				if (error instanceof TypeError) return json(response, 400, { error: error.message });
				throw error;
			}
		}

		if (usage !== undefined && request.method === "GET" && path === "/v1/usage") {
			const days = Number(url.searchParams.get("days") ?? 7);
			if (!Number.isInteger(days) || days < 1 || days > 92) {
				return json(response, 400, { error: "days must be a whole number from 1 to 92" });
			}
			return json(response, 200, await usage.report(days));
		}
		if (request.method === "GET" && path === "/v1/transcript") {
			// The server's token and an owner's may read any user's: `?user=<name>`.
			const images = url.searchParams.get("images") === "1";
			const chat = chatFor(agent, user, url.searchParams.get("chat") ?? undefined);
			if ("error" in chat) return json(response, chat.status, { error: chat.error });
			if (chat.conversation !== undefined) {
				return json(response, 200, { items: await conversationTranscript(chat.conversation, { images }) });
			}
			const asked = url.searchParams.get("user");
			if (asked !== null && asked !== user?.name) {
				if (user !== undefined && user.role !== "owner") {
					return json(response, 403, { error: `${user.name} (${user.role}) may only read their own transcript` });
				}
				if (users?.users.get(asked) === undefined) return json(response, 404, { error: `no user ${asked}` });
				return json(response, 200, { items: await conversationTranscript(users.conversation(asked), { images }) });
			}
			const conversation = user === undefined || users === undefined ? host.root : users.conversation(user.name);
			return json(response, 200, { items: await conversationTranscript(conversation, { images }) });
		}

		json(response, 404, { error: `no route ${request.method} ${path}` });
	}

	server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const url = new URL(request.url ?? "/", "http://gbot");
		const given = bearer(request) ?? url.searchParams.get("token");
		const user = sameToken(given, token) ? undefined : userOf(given, url.pathname);
		if (user === null) {
			socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			return;
		}
		const routed = route(url.pathname);
		if ("error" in routed || routed.path !== "/v1/events") {
			socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
			return;
		}
		const agent = routed.agent;
		const live = url.searchParams.get("live") === "1";
		const chat = chatFor(agent, user?.user, url.searchParams.get("chat") ?? undefined);
		if ("error" in chat) {
			const status =
				chat.status === 403 ? "403 Forbidden" : chat.status === 404 ? "404 Not Found" : "400 Bad Request";
			socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
			return;
		}
		sockets.handleUpgrade(request, socket, head, (ws) => client(ws, agent, user?.user, live, chat));
	});

	/**
	 * One WebSocket client. A user's hears only what is for them, and only an owner hears approval requests. With `live`,
	 * it also follows its conversation (the owner's: the agent's root) as `live` and `activity` frames, and may send
	 * `{ "type": "interrupt" }` to stop the conversation's current run.
	 */
	function client(
		ws: WebSocket,
		{ host, router: agentRouter, approvals, users, chats: agentChats }: ApiAgent,
		user?: User,
		live = false,
		chat: ChatTarget = {},
	): void {
		// A chat beside the main one has a router and conversation of its own; its events carry no user.
		const router = chat.router ?? agentRouter;
		const send = (
			event:
				| RouterEvent
				| LiveFrame
				| ActivityFrame
				| { type: "error"; error: string }
				| { type: "ready"; agent: string; chat?: string }
				| { type: "chat_deleted"; chat: string }
				| { type: "approval"; request: ApprovalRequest },
		) => {
			if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
		};
		const conversation =
			chat.conversation ?? (user === undefined || users === undefined ? host.root : users.conversation(user.name));
		let stopLive: Promise<(() => Promise<void>) | undefined> = Promise.resolve(undefined);
		const stop = router.subscribe((event) => {
			if (user === undefined || chat.router !== undefined || event.user === user.name) send(event);
		});
		const stopApprovals = approvals?.subscribe((request) => {
			if (user === undefined || approvals.mayDecide(request, user)) send({ type: "approval", request });
		});
		// Decisions too, wherever they were made, so a client clears the requests answered elsewhere.
		const stopDecided = approvals?.onDecided((request) => {
			if (user === undefined || approvals.mayDecide(request, user)) send({ type: "approval", request });
		});
		// A deleted chat ends its sockets: the client hears why, then the socket closes.
		const stopDeleted =
			chat.id === undefined
				? undefined
				: agentChats?.onDelete((id) => {
						if (id !== chat.id) return;
						send({ type: "chat_deleted", chat: id });
						ws.close(1000, "chat deleted");
					});
		ws.on("close", () => {
			stop();
			stopDeleted?.();
			stopApprovals?.();
			stopDecided?.();
			void stopLive.then((stopWatch) => stopWatch?.()).catch(() => undefined);
		});
		ws.on("message", (data) => {
			let message: { type?: unknown; text?: unknown; id?: unknown };
			try {
				message = JSON.parse(data.toString()) as typeof message;
			} catch {
				return send({ type: "error", error: "messages must be JSON" });
			}
			if (message.type === "interrupt") {
				void conversation.abort(BACKGROUND_CONTEXT).catch((error: unknown) => {
					send({ type: "error", error: `could not interrupt: ${(error as Error).message}` });
				});
				return;
			}
			if (message.type !== "message" || typeof message.text !== "string" || message.text.trim() === "") {
				return send({ type: "error", error: 'send { "type": "message", "text": "...", "id"?: "..." }' });
			}
			try {
				router.accept({
					channel: "ws",
					id: typeof message.id === "string" ? message.id : undefined,
					text: message.text,
					...(user === undefined || chat.router !== undefined ? {} : { user: user.name }),
				});
				if (chat.id !== undefined) void agentChats?.touch(chat.id, message.text).catch(() => undefined);
			} catch (error) {
				if (error instanceof MessageConflict) return send({ type: "error", error: error.message });
				// Such as a chat deleted meanwhile, whose router takes no more messages.
				return send({ type: "error", error: (error as Error).message });
			}
		});
		send({ type: "ready", agent: host.agent.name, ...(chat.id === undefined ? {} : { chat: chat.id }) });
		if (live) {
			stopLive = watchLive(conversation, { send }).catch((error: unknown) => {
				send({ type: "error", error: `could not follow the conversation: ${(error as Error).message}` });
				return undefined;
			});
		}
	}

	const listen = { host: options.listen?.host ?? "127.0.0.1", port: options.listen?.port ?? 8080 };
	await new Promise<void>((done, fail) => {
		server.once("error", fail);
		server.listen(listen.port, listen.host, () => {
			server.off("error", fail);
			done();
		});
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("the API server has no TCP address");
	const shown = listen.host === "0.0.0.0" || listen.host === "::" ? "localhost" : listen.host;
	return {
		url: `http://${shown.includes(":") ? `[${shown}]` : shown}:${address.port}`,
		host: listen.host,
		port: address.port,
		token,
		close: async () => {
			for (const ws of sockets.clients) ws.terminate();
			sockets.close();
			server.closeAllConnections();
			await new Promise<void>((done) => server.close(() => done()));
		},
	};
}

const CHATS_OWNER = "chats are the owner's: only the server's token or the first owner's may use them";

/** A chat a request names: nothing for the main chat, else its ID, router and conversation. */
interface ChatTarget {
	readonly id?: string;
	readonly router?: MessageRouter;
	readonly conversation?: Conversation;
}

/** Whether a caller may use the agent's chats: the server's token, or the first owner's. */
function mayChat(agent: ApiAgent, user: User | undefined): boolean {
	return user === undefined || (agent.users !== undefined && user === agent.users.users.primary);
}

/** The chat a request's `chat` names (`main` or none is the main chat), or why it cannot have it. */
function chatFor(
	agent: ApiAgent,
	user: User | undefined,
	value: unknown,
): ChatTarget | { readonly status: number; readonly error: string } {
	if (value === undefined || value === null || value === "" || value === MAIN_CHAT) return {};
	if (typeof value !== "string") return { status: 400, error: "`chat` must be a chat's ID" };
	if (agent.chats === undefined) return { status: 404, error: `no chat ${value}` };
	if (!mayChat(agent, user)) return { status: 403, error: CHATS_OWNER };
	const router = agent.chats.router(value);
	const conversation = agent.chats.conversation(value);
	if (router === undefined || conversation === undefined) return { status: 404, error: `no chat ${value}` };
	return { id: value, router, conversation };
}

/** The agent's active transcript, as text: inputs, answers, and `send_to_user` messages. */
export async function transcript(host: AgentHost, options: TranscriptOptions = {}): Promise<TranscriptItem[]> {
	return await conversationTranscript(host.root, options);
}

export interface TranscriptOptions {
	/**
	 * Add an `image` item before each answer that followed tool calls returning images: the last one, as the agent
	 * saw it when it spoke. Only the newest {@link TRANSCRIPT_IMAGES} are kept.
	 */
	readonly images?: boolean;
}

/** The transcript of any conversation of the agent, such as a helper's. */
export async function conversationTranscript(
	conversation: { context: AgentHost["root"]["context"] },
	options: TranscriptOptions = {},
): Promise<TranscriptItem[]> {
	const { entries } = await conversation.context(BACKGROUND_CONTEXT);
	const items: TranscriptItem[] = [];
	const seen: Seen = { count: 0 };
	for (const entry of entries) transcriptItems(entry, items, options.images === true ? seen : undefined);
	if (options.images !== true) return items;
	let keep = TRANSCRIPT_IMAGES;
	for (let i = items.length - 1; i >= 0; i--) {
		if (items[i]!.role === "image" && keep-- <= 0) items.splice(i, 1);
	}
	return items;
}

/** Images tools returned since the agent last spoke: the last one and how many. */
interface Seen {
	last?: { entryId: EntryId; tool: string; mimeType: string; data: string };
	count: number;
}

function flush(items: TranscriptItem[], seen: Seen | undefined): void {
	if (seen?.last === undefined) return;
	const { entryId, tool, mimeType, data } = seen.last;
	items.push({ entryId, role: "image", text: tool, image: { mimeType, data, count: seen.count } });
	seen.last = undefined;
	seen.count = 0;
}

function transcriptItems(entry: EntryRecord, items: TranscriptItem[], seen: Seen | undefined): void {
	for (const message of entry.model ?? []) {
		const role = (message as { role?: string }).role;
		const content = (message as { content?: unknown }).content;
		if (role === "user") {
			const text = typeof content === "string" ? content : textOf(content);
			if (text === "") continue;
			// Images no answer followed (the run stopped) are dropped: nothing in the chat refers to them.
			if (seen !== undefined) {
				seen.last = undefined;
				seen.count = 0;
			}
			items.push({ entryId: entry.id, role: "user", text });
		} else if (role === "toolResult" && seen !== undefined && Array.isArray(content)) {
			const tool = String((message as { toolName?: unknown }).toolName ?? "");
			for (const block of content as { type?: string; data?: unknown; mimeType?: unknown }[]) {
				if (block?.type !== "image" || typeof block.data !== "string") continue;
				const mimeType = String(block.mimeType);
				if (!IMAGE_TYPES.has(mimeType)) continue;
				seen.last = { entryId: entry.id, tool, mimeType, data: block.data };
				seen.count++;
			}
		} else if (role === "assistant" && Array.isArray(content)) {
			for (const block of content as {
				type?: string;
				text?: string;
				name?: string;
				arguments?: { text?: unknown };
			}[]) {
				if (block.type === "text" && block.text) {
					flush(items, seen);
					items.push({ entryId: entry.id, role: "assistant", text: block.text });
				}
				if (
					block.type === "toolCall" &&
					block.name === "send_to_user" &&
					typeof block.arguments?.text === "string"
				) {
					flush(items, seen);
					items.push({ entryId: entry.id, role: "send_to_user", text: block.arguments.text });
				}
			}
		}
	}
}

function textOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((block: { type?: string; text?: string }) => (block?.type === "text" ? (block.text ?? "") : ""))
		.join("");
}

function bearer(request: IncomingMessage): string | undefined {
	const header = request.headers.authorization;
	return header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : undefined;
}

function sameToken(given: string | null | undefined, token: string): boolean {
	if (typeof given !== "string") return false;
	const a = Buffer.from(given);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

const STATIC = fileURLToPath(new URL("../static/", import.meta.url));

/**
 * Send one of the dashboard's static files. A strict content security policy keeps the page to its own script and
 * the API on this origin, and `no-referrer` keeps the address bar out of other sites' logs.
 */
async function page(response: ServerResponse, type: string, file: string): Promise<void> {
	const body = await readFile(`${STATIC}${file}`);
	response.writeHead(200, {
		"content-type": type,
		"cache-control": "no-cache",
		"content-security-policy":
			"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; " +
			"img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
	});
	response.end(body);
}

/** What `GET /v1/mcp` answers: each server, where it comes from, and how it is doing. */
async function mcpStatus(mcp: Mcp | undefined, managed: ManagedMcp | undefined, restart: boolean) {
	const kept = managed === undefined ? [] : await managed.list();
	const signedIn = mcp === undefined || mcp.oauthServers.length === 0 ? {} : await mcp.signedIn().catch(() => ({}));
	const names = [
		...new Set([
			...Object.keys(mcp?.servers ?? {}),
			...kept.map((server) => server.name),
			// Not a name the owner switched off that no server has any more.
			...Object.entries(mcp?.status ?? {}).flatMap(([name, status]) => (status.state === "disabled" ? [] : [name])),
		]),
	];
	const servers = names.sort().map((name) => {
		const own = kept.find((server) => server.name === name);
		const running = mcp?.servers[name];
		const fromConfig = running !== undefined && own === undefined && !mcp?.isAdded(name);
		const settings = own ?? running ?? {};
		const status = mcp?.status[name];
		return {
			name,
			source: fromConfig ? "config" : "added",
			kind: settings.url !== undefined ? "remote" : (running?.runOn ?? "host") === "computer" ? "computer" : "local",
			...(settings.url === undefined ? {} : { url: settings.url }),
			...(settings.command === undefined ? {} : { command: settings.command, args: settings.args ?? [] }),
			// The config's header and environment values are never shown; the kept ones show as "(secret)" or a reference.
			...(settings.headers === undefined
				? {}
				: {
						headers: fromConfig
							? Object.fromEntries(Object.keys(settings.headers).map((key) => [key, "(secret)"]))
							: settings.headers,
					}),
			...(settings.env === undefined
				? {}
				: {
						env: fromConfig
							? Object.fromEntries(Object.keys(settings.env).map((key) => [key, "(secret)"]))
							: settings.env,
					}),
			oauth: settings.oauth !== undefined,
			...(settings.oauth === undefined ? {} : { signedIn: (signedIn as Record<string, string[]>)[name] ?? [] }),
			approval: settings.approval ?? "writes",
			...(settings.tools === undefined ? {} : { only: settings.tools }),
			// Added since the server started, and not reloaded yet.
			state: status?.state ?? "pending",
			disabled: status?.state === "disabled",
			tools: status?.tools ?? [],
			...(status?.error === undefined ? {} : { error: status.error }),
		};
	});
	return { manage: managed !== undefined, restart, servers };
}

function json(response: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	response.end(text);
}

async function readBody(request: IncomingMessage): Promise<string> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of request as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > MAX_BODY) throw new Error("the body is larger than 1 MiB");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}
