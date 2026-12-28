// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The network side of `gbot attach`: a client of a running gbot server's API that follows one conversation live and
// steers it. It has no terminal code, so programs and tests can use it too. See "Attaching to a running agent" in
// docs/PROGRAMMERS_MANUAL.md.
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { ApprovalDecision, ApprovalRequest } from "./approvals.ts";
import type { ActivityFrame, LiveFrame } from "./live.ts";

export interface AttachOptions {
	/** The server, such as `http://127.0.0.1:8080` or `https://gbot.example.com`. */
	readonly url: string;
	/** The server's token, or a user's (then the client follows that user's conversation). */
	readonly token: string;
	/** With several agents on the server: which one. Default: the server's only agent. */
	readonly agent?: string;
	/** Which chat to follow: `main` (default) or a chat's ID, as `GET /v1/chats` lists them. */
	readonly chat?: string;
}

/** A chat of the agent, as `GET /v1/chats` lists it. */
export interface ChatInfo {
	readonly id: string;
	readonly title: string;
	readonly main: boolean;
	readonly createdAt?: string;
	readonly lastMessageAt?: string;
}

/** One of the agent's MCP servers, as `GET /v1/mcp` shows it. */
export interface McpServerInfo {
	readonly name: string;
	/** `config`: named in the config file; `added`: added while the agent runs. */
	readonly source: "config" | "added";
	readonly kind: "remote" | "local" | "computer";
	readonly url?: string;
	readonly command?: string;
	readonly state: "connected" | "cached" | "sign-in" | "unreachable" | "error" | "disabled" | "pending";
	readonly disabled?: boolean;
	readonly tools: readonly string[];
	readonly error?: string;
	readonly oauth: boolean;
	readonly signedIn?: readonly string[];
}

/** One stored line of the transcript, as `GET /v1/transcript` returns it. */
export interface TranscriptLine {
	readonly entryId: number;
	readonly role: "user" | "assistant" | "send_to_user";
	readonly text: string;
}

/** What the client hears from the server. */
export type AttachEvent =
	| { readonly type: "ready"; readonly agent: string; readonly chat?: string }
	| LiveFrame
	| ActivityFrame
	| { readonly type: "accepted"; readonly id: string }
	| { readonly type: "answer"; readonly ids: readonly string[]; readonly status: string; readonly text: string }
	| { readonly type: "message"; readonly text: string }
	| { readonly type: "approval"; readonly request: ApprovalRequest }
	| { readonly type: "error"; readonly error: string }
	/** The chat this client follows was deleted; the server closes the connection next. */
	| { readonly type: "chat_deleted"; readonly chat: string }
	| { readonly type: "closed"; readonly code: number; readonly reason: string };

export class AttachClient {
	readonly options: AttachOptions;
	#ws: WebSocket | undefined;
	#chat: string;
	/** Connections closed to follow another chat: their close is no news. */
	readonly #left = new WeakSet<WebSocket>();
	readonly #listeners = new Set<(event: AttachEvent) => void>();

	constructor(options: AttachOptions) {
		this.options = { ...options, url: options.url.replace(/\/+$/, "") };
		this.#chat = options.chat ?? "main";
	}

	/** The chat this client follows: `main` or a chat's ID. */
	get chat(): string {
		return this.#chat;
	}

	/** The API path of `path` (such as `/transcript`) for this client's agent. */
	path(path: string): string {
		const agent = this.options.agent;
		return `/v1${agent === undefined ? "" : `/agents/${encodeURIComponent(agent)}`}${path}`;
	}

	/** Hear every event. Returns a function that stops listening. */
	on(listener: (event: AttachEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Open the live connection. Resolves once the server said `ready`; rejects when it refuses. */
	async connect(): Promise<string> {
		const url = new URL(`${this.options.url}${this.path("/events")}`);
		url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
		url.searchParams.set("live", "1");
		if (this.#chat !== "main") url.searchParams.set("chat", this.#chat);
		const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.options.token}` } });
		this.#ws = ws;
		return await new Promise<string>((resolve, reject) => {
			let ready = false;
			ws.on("message", (data) => {
				let event: AttachEvent;
				try {
					event = JSON.parse(data.toString()) as AttachEvent;
				} catch {
					return;
				}
				if (event.type === "ready" && !ready) {
					ready = true;
					resolve(event.agent);
				}
				// The close that follows is no news: whoever listens hears why, and may follow another chat.
				if (event.type === "chat_deleted") this.#left.add(ws);
				this.#emit(event);
			});
			ws.on("unexpected-response", (_request, response) => {
				reject(new Error(`the server answered ${response.statusCode} ${response.statusMessage ?? ""}`.trim()));
			});
			ws.on("error", (error) => {
				if (!ready) reject(error);
			});
			ws.on("close", (code, reason) => {
				if (!ready) reject(new Error(`the server closed the connection (${code})`));
				if (!this.#left.has(ws)) this.#emit({ type: "closed", code, reason: reason.toString() });
			});
		});
	}

	/** The newest `limit` stored lines of the conversation. */
	async transcript(limit = 40): Promise<TranscriptLine[]> {
		const query = this.#chat === "main" ? "" : `?chat=${encodeURIComponent(this.#chat)}`;
		const { items } = (await this.#request("GET", `/transcript${query}`)) as { items: TranscriptLine[] };
		return items.slice(-limit);
	}

	/** The agent's chats: the main one first, then the most recently used. */
	async chats(): Promise<ChatInfo[]> {
		const { chats } = (await this.#request("GET", "/chats")) as { chats: ChatInfo[] };
		return chats;
	}

	/** Make a new, empty chat; its title is `title`, else the start of its first message. */
	async createChat(title?: string): Promise<ChatInfo> {
		return (await this.#request("POST", "/chats", title === undefined ? {} : { title })) as ChatInfo;
	}

	/** Rename a chat (not the main one). */
	async renameChat(id: string, title: string): Promise<ChatInfo> {
		return (await this.#request("PATCH", `/chats/${encodeURIComponent(id)}`, { title })) as ChatInfo;
	}

	/** Delete a chat (not the main one), and its history, for good. */
	async deleteChat(id: string): Promise<void> {
		await this.#request("DELETE", `/chats/${encodeURIComponent(id)}`);
	}

	/**
	 * Follow another chat: close this connection, without a `closed` event, and open one to that chat. Resolves once
	 * the server said `ready`.
	 */
	async switchChat(id: string): Promise<string> {
		const old = this.#ws;
		if (old !== undefined) {
			this.#left.add(old);
			old.close();
		}
		this.#ws = undefined;
		this.#chat = id;
		return await this.connect();
	}

	/**
	 * Send a message. While the agent works, an owner's message steers the running turn. Returns its ID as `accepted`
	 * and `answer` events name it (`ws:<id>`).
	 */
	send(text: string, id: string = randomUUID()): string {
		this.#send({ type: "message", text, id });
		return `ws:${id}`;
	}

	/** Stop the agent's current run: the model request and tool calls under way are aborted. */
	interrupt(): void {
		this.#send({ type: "interrupt" });
	}

	/**
	 * Approve or deny a gated tool call by its code. `always` approves it and lets later calls of its tool run without
	 * asking (an owner's token only); `also` names the other waiting requests of that tool it approved too.
	 */
	async decide(
		code: string,
		decision: ApprovalDecision,
	): Promise<ApprovalRequest & { readonly also?: readonly string[] }> {
		try {
			return (await this.#request("POST", `/approvals/${encodeURIComponent(code)}`, {
				decision,
			})) as ApprovalRequest;
		} catch (error) {
			// Already decided somewhere else: the request as it stands, so the caller can show it.
			const request = (error as { request?: ApprovalRequest }).request;
			if (request !== undefined && request.status !== "pending") return request;
			throw error;
		}
	}

	/** The agent's MCP servers and how each is doing; `manage` says whether they can be switched off and on. */
	async mcp(): Promise<{ readonly manage: boolean; readonly servers: readonly McpServerInfo[] }> {
		return (await this.#request("GET", "/mcp")) as { manage: boolean; servers: McpServerInfo[] };
	}

	/**
	 * Connect to an MCP server again (`reload`; without `name`, every server), or switch one off or on again, keeping
	 * its settings and sign-ins. The agent's tools change at once. Resolves with the server as it is then.
	 */
	async mcpAction(action: "reload" | "disable" | "enable", name?: string): Promise<McpServerInfo[]> {
		if (name === undefined) {
			if (action !== "reload") throw new Error(`${action} needs a server's name`);
			return ((await this.#request("POST", "/mcp/reload", {})) as { servers: McpServerInfo[] }).servers;
		}
		const { server } = (await this.#request("POST", `/mcp/servers/${encodeURIComponent(name)}/${action}`, {})) as {
			server: McpServerInfo;
		};
		return [server];
	}

	/** The requests waiting for a decision. */
	async approvals(): Promise<ApprovalRequest[]> {
		const { approvals } = (await this.#request("GET", "/approvals")) as { approvals: ApprovalRequest[] };
		return approvals.filter((request) => request.status === "pending");
	}

	close(): void {
		this.#ws?.close();
		this.#ws = undefined;
	}

	#send(message: object): void {
		const ws = this.#ws;
		if (ws === undefined || ws.readyState !== WebSocket.OPEN) throw new Error("not connected to the server");
		ws.send(JSON.stringify(message));
	}

	#emit(event: AttachEvent): void {
		for (const listener of this.#listeners) listener(event);
	}

	async #request(method: string, path: string, body?: object): Promise<unknown> {
		const response = await fetch(`${this.options.url}${this.path(path)}`, {
			method,
			headers: {
				authorization: `Bearer ${this.options.token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await response.text();
		const json = text === "" ? {} : (JSON.parse(text) as { error?: string; request?: unknown });
		if (!response.ok) {
			throw Object.assign(new Error(json.error ?? `${method} ${path}: ${response.status}`), {
				request: json.request,
			});
		}
		return json;
	}
}
