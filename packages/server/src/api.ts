// The HTTP and WebSocket API of `gbot serve`. See "The gbot server" in docs/PROGRAMMERS_MANUAL.md.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { type WebSocket, WebSocketServer } from "ws";
import type { AgentHost } from "./agent-host.ts";
import type { Router, RouterEvent } from "./router.ts";
import type { RoutineSpec, Routines } from "./routines.ts";
import type { HostPort } from "./view.ts";

export interface ApiServerOptions {
	readonly host: AgentHost;
	readonly router: Router;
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
	/** `user`: an input; `assistant`: the agent's text; `send_to_user`: a message the agent sent with the tool. */
	readonly role: "user" | "assistant" | "send_to_user";
	readonly text: string;
}

const MAX_BODY = 1024 * 1024;

/**
 * Serve the agent's API. Every route except `GET /v1/health` needs `Authorization: Bearer <token>`; the WebSocket at
 * `/v1/events` also takes the token as `?token=`, since browsers cannot set its headers.
 */
export async function startApiServer(options: ApiServerOptions): Promise<ApiServer> {
	const token = options.token ?? randomBytes(16).toString("base64url");
	if (token.length < 16) throw new Error("the API token must be at least 16 characters");
	const { host, router, routines } = options;
	const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });

	const server = createServer((request, response) => {
		handle(request, response).catch((error: unknown) => {
			if (!response.headersSent)
				json(response, 500, { error: error instanceof Error ? error.message : String(error) });
			else response.destroy();
		});
	});

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const url = new URL(request.url ?? "/", "http://gbot");
		const path = url.pathname;
		if (request.method === "GET" && path === "/v1/health")
			return json(response, 200, { ok: true, agent: host.agent.name });
		const webhook = options.webhooks?.find(
			(candidate) => path === candidate.path || path.startsWith(`${candidate.path}/`),
		);
		if (webhook !== undefined) return webhook.handle(request, response);
		if (!sameToken(bearer(request), token)) return json(response, 401, { error: "missing or wrong bearer token" });

		if (request.method === "POST" && path === "/v1/messages") {
			let body: { text?: unknown; id?: unknown; wait?: unknown };
			try {
				body = JSON.parse(await readBody(request)) as typeof body;
			} catch (error) {
				return json(response, 400, { error: `the body must be JSON: ${(error as Error).message}` });
			}
			if (typeof body.text !== "string" || body.text.trim() === "") {
				return json(response, 400, { error: "`text` must be a non-empty string" });
			}
			if (body.id !== undefined && (typeof body.id !== "string" || body.id === "")) {
				return json(response, 400, { error: "`id` must be a non-empty string" });
			}
			const id = router.accept({ channel: "http", id: body.id, text: body.text });
			if (body.wait === true || url.searchParams.get("wait") === "true") {
				return json(response, 200, await router.wait(id));
			}
			return json(response, 202, router.status(id));
		}

		const message = /^\/v1\/messages\/([^/]+)$/.exec(path);
		if (request.method === "GET" && message !== null) {
			const id = decodeURIComponent(message[1] ?? "");
			const status = url.searchParams.get("wait") === "true" ? await router.wait(id) : router.status(id);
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

		if (request.method === "GET" && path === "/v1/transcript") {
			return json(response, 200, { items: await transcript(host) });
		}

		json(response, 404, { error: `no route ${request.method} ${path}` });
	}

	server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const url = new URL(request.url ?? "/", "http://gbot");
		if (url.pathname !== "/v1/events" || !sameToken(bearer(request) ?? url.searchParams.get("token"), token)) {
			socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			return;
		}
		sockets.handleUpgrade(request, socket, head, (ws) => client(ws));
	});

	function client(ws: WebSocket): void {
		const send = (event: RouterEvent | { type: "error"; error: string } | { type: "ready"; agent: string }) => {
			if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
		};
		const stop = router.subscribe(send);
		ws.on("close", stop);
		ws.on("message", (data) => {
			let message: { type?: unknown; text?: unknown; id?: unknown };
			try {
				message = JSON.parse(data.toString()) as typeof message;
			} catch {
				return send({ type: "error", error: "messages must be JSON" });
			}
			if (message.type !== "message" || typeof message.text !== "string" || message.text.trim() === "") {
				return send({ type: "error", error: 'send { "type": "message", "text": "...", "id"?: "..." }' });
			}
			router.accept({
				channel: "ws",
				id: typeof message.id === "string" ? message.id : undefined,
				text: message.text,
			});
		});
		send({ type: "ready", agent: host.agent.name });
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

/** The agent's active transcript, as text: inputs, answers, and `send_to_user` messages. */
export async function transcript(host: AgentHost): Promise<TranscriptItem[]> {
	const view = await host.root.viewState(BACKGROUND_CONTEXT);
	try {
		return view.value.entries.flatMap(transcriptItems);
	} finally {
		view.dispose();
	}
}

function transcriptItems(entry: EntryRecord): TranscriptItem[] {
	const items: TranscriptItem[] = [];
	for (const message of entry.model ?? []) {
		const role = (message as { role?: string }).role;
		const content = (message as { content?: unknown }).content;
		if (role === "user") {
			const text = typeof content === "string" ? content : textOf(content);
			if (text !== "") items.push({ entryId: entry.id, role: "user", text });
		} else if (role === "assistant" && Array.isArray(content)) {
			for (const block of content as {
				type?: string;
				text?: string;
				name?: string;
				arguments?: { text?: unknown };
			}[]) {
				if (block.type === "text" && block.text)
					items.push({ entryId: entry.id, role: "assistant", text: block.text });
				if (
					block.type === "toolCall" &&
					block.name === "send_to_user" &&
					typeof block.arguments?.text === "string"
				) {
					items.push({ entryId: entry.id, role: "send_to_user", text: block.arguments.text });
				}
			}
		}
	}
	return items;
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
