// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A minimal client for the Chrome DevTools Protocol over one WebSocket, with flattened sessions for targets.

type Listener = (params: Record<string, unknown>, sessionId: string | undefined) => void;

interface Pending {
	readonly method: string;
	readonly resolve: (value: Record<string, unknown>) => void;
	readonly reject: (error: Error) => void;
}

/** A CDP error, such as `No node with given id found`. */
export class CdpError extends Error {
	readonly method: string;
	readonly code: number;

	constructor(method: string, code: number, message: string) {
		super(`${method}: ${message}`);
		this.method = method;
		this.code = code;
	}
}

export class CdpConnection {
	readonly #socket: WebSocket;
	readonly #pending = new Map<number, Pending>();
	readonly #listeners = new Map<string, Set<Listener>>();
	#nextId = 1;
	#closed = false;

	private constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.addEventListener("message", (event) => this.#receive(String(event.data)));
		socket.addEventListener("close", () => this.#close(new Error("the browser closed the DevTools connection")));
		socket.addEventListener("error", () => this.#close(new Error("the DevTools connection failed")));
	}

	/** Connect to a DevTools WebSocket URL, such as Chrome's `webSocketDebuggerUrl`. */
	static open(url: string, timeoutMs = 10_000): Promise<CdpConnection> {
		return new Promise((resolve, reject) => {
			const socket = new WebSocket(url);
			const timer = setTimeout(() => {
				socket.close();
				reject(new Error(`no answer from the browser's DevTools at ${url} within ${timeoutMs} ms`));
			}, timeoutMs);
			socket.addEventListener("open", () => {
				clearTimeout(timer);
				resolve(new CdpConnection(socket));
			});
			socket.addEventListener("error", () => {
				clearTimeout(timer);
				reject(new Error(`cannot connect to the browser's DevTools at ${url}`));
			});
		});
	}

	get closed(): boolean {
		return this.#closed;
	}

	/**
	 * Call a method, on a target's session when `sessionId` is given. Fails after `timeoutMs`, since a page that hangs
	 * its renderer would otherwise hang the call.
	 */
	send<T = Record<string, unknown>>(
		method: string,
		params: object = {},
		sessionId?: string,
		timeoutMs = 30_000,
	): Promise<T> {
		if (this.#closed) return Promise.reject(new Error("the DevTools connection is closed"));
		const id = this.#nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`${method}: no answer from the browser within ${timeoutMs / 1000} s`));
			}, timeoutMs);
			this.#pending.set(id, {
				method,
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value as T);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
		});
	}

	/** Call `listener` for each event named `method`. Returns a function that stops the calls. */
	on(method: string, listener: Listener): () => void {
		let set = this.#listeners.get(method);
		if (set === undefined) {
			set = new Set();
			this.#listeners.set(method, set);
		}
		set.add(listener);
		return () => set.delete(listener);
	}

	/** Wait for the first `method` event that `match` accepts, or fail after `timeoutMs`. */
	waitFor(
		method: string,
		match: (params: Record<string, unknown>, sessionId: string | undefined) => boolean,
		timeoutMs: number,
	): { readonly promise: Promise<boolean>; cancel(): void } {
		let off = () => {};
		let timer: NodeJS.Timeout | undefined;
		const promise = new Promise<boolean>((resolve) => {
			off = this.on(method, (params, sessionId) => {
				if (!match(params, sessionId)) return;
				off();
				clearTimeout(timer);
				resolve(true);
			});
			timer = setTimeout(() => {
				off();
				resolve(false);
			}, timeoutMs);
		});
		return {
			promise,
			cancel: () => {
				off();
				clearTimeout(timer);
			},
		};
	}

	close(): void {
		this.#socket.close();
		this.#close(new Error("the DevTools connection is closed"));
	}

	#receive(data: string): void {
		const message = JSON.parse(data) as {
			id?: number;
			result?: Record<string, unknown>;
			error?: { code: number; message: string };
			method?: string;
			params?: Record<string, unknown>;
			sessionId?: string;
		};
		if (message.id !== undefined) {
			const pending = this.#pending.get(message.id);
			if (pending === undefined) return;
			this.#pending.delete(message.id);
			if (message.error) pending.reject(new CdpError(pending.method, message.error.code, message.error.message));
			else pending.resolve(message.result ?? {});
			return;
		}
		if (message.method === undefined) return;
		for (const listener of [...(this.#listeners.get(message.method) ?? [])]) {
			listener(message.params ?? {}, message.sessionId);
		}
	}

	#close(error: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
	}
}

/**
 * The DevTools WebSocket URL of the browser at `url`. A `ws://` or `wss://` URL is returned as it is. For
 * `http://host:port`, it is the URL Chrome reports at `/json/version`, with its host and port replaced by the ones
 * given: Chrome names the address it listens on, which a proxy in between changes.
 */
export async function devtoolsEndpoint(url: string, timeoutMs = 10_000): Promise<string> {
	if (/^wss?:\/\//i.test(url)) return url;
	const base = new URL(url);
	if (base.protocol !== "http:" && base.protocol !== "https:") {
		throw new Error(`a DevTools endpoint is ws:// or http://, not ${JSON.stringify(url)}`);
	}
	let response: Response;
	try {
		response = await fetch(new URL("/json/version", base), { signal: AbortSignal.timeout(timeoutMs) });
	} catch (cause) {
		throw new Error(`no browser answers at ${base.origin}: ${cause instanceof Error ? cause.message : cause}`);
	}
	if (!response.ok) throw new Error(`${base.origin}/json/version answered ${response.status}`);
	const { webSocketDebuggerUrl } = (await response.json()) as { webSocketDebuggerUrl?: string };
	if (webSocketDebuggerUrl === undefined) throw new Error(`${base.origin}/json/version has no webSocketDebuggerUrl`);
	const socket = new URL(webSocketDebuggerUrl);
	socket.protocol = base.protocol === "https:" ? "wss:" : "ws:";
	socket.host = base.host;
	return socket.href;
}
