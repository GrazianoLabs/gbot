// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The live view: a web page that shows the agent's screen, through noVNC and a WebSocket bridge to the desktop's VNC
// server. See "Watching the agent's screen" in docs/PROGRAMMERS_MANUAL.md.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { dirname, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { type WebSocket, WebSocketServer } from "ws";

export interface HostPort {
	readonly host: string;
	readonly port: number;
}

export interface ViewServerOptions {
	/**
	 * The VNC server that shows the screen, or a function that names it for each new viewer. Default
	 * `172.16.0.2:5900`: x11vnc in the desktop image, on the first tap device. `gbot serve` without `view.vnc` follows
	 * the first agent's microVM to whichever tap device it took.
	 */
	readonly vnc?: HostPort | (() => HostPort);
	/**
	 * Where the page listens. Default `127.0.0.1:6080`, this machine only; use host `0.0.0.0` to open it from other
	 * machines. Port 0 picks a free port.
	 */
	readonly listen?: Partial<HostPort>;
	/** Let viewers use the mouse and keyboard. Default false: the server drops their input before it reaches the VNC server. */
	readonly control?: boolean;
	/** The secret in the page's link. Default: 128 random bits. */
	readonly token?: string;
	/** Called with a line for each viewer that connects or leaves. */
	readonly onLog?: (line: string) => void;
}

export interface ViewServer {
	/** The page's link, token included, for the listen address (`localhost` when it listens on all addresses). */
	readonly url: string;
	readonly host: string;
	readonly port: number;
	readonly token: string;
	readonly control: boolean;
	/** Stop listening and disconnect every viewer. */
	close(): Promise<void>;
}

const DEFAULT_VNC: HostPort = { host: "172.16.0.2", port: 5900 };
const STATIC = fileURLToPath(new URL("../static/", import.meta.url));
// The package's exports point at core/rfb.js; the files it imports sit around it, under core/ and vendor/.
const NOVNC = dirname(dirname(fileURLToPath(import.meta.resolve("@novnc/novnc"))));

/**
 * Serve the live view: a page that shows the VNC server's screen in the browser, and a WebSocket bridge from the page
 * to the VNC server. The page's link carries a token, and the bridge refuses connections without it. Unless `control`
 * is set, viewers only watch: the bridge passes the messages a viewer needs to receive the screen and drops its
 * keyboard, mouse, clipboard and resize messages, whatever the viewer's software does.
 */
export async function startViewServer(options: ViewServerOptions = {}): Promise<ViewServer> {
	const option = options.vnc ?? DEFAULT_VNC;
	const vnc = typeof option === "function" ? option : () => option;
	const control = options.control ?? false;
	const token = options.token ?? randomBytes(16).toString("base64url");
	if (!/^[\w-]{16,}$/.test(token)) throw new Error("the view token must be at least 16 letters, digits, - or _");
	const log = options.onLog ?? (() => {});
	const sockets = new Set<WebSocket>();

	const http = createServer((request, response) => {
		serveHttp(request, response, token, control, vnc).catch(() => {
			if (!response.headersSent) response.writeHead(500);
			response.end();
		});
	});
	const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });
	http.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const url = new URL(request.url ?? "/", "http://view");
		if (url.pathname !== "/websockify" || !sameToken(url.searchParams.get("token"), token)) {
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
			return;
		}
		wss.handleUpgrade(request, socket, head, (ws) => {
			const who = request.socket.remoteAddress ?? "a viewer";
			sockets.add(ws);
			ws.once("close", () => sockets.delete(ws));
			// Log only viewers that reach the screen: a page waiting for the VM retries every few seconds.
			bridge(ws, vnc(), control, () => {
				log(`viewer ${who} connected (${control ? "control" : "view only"})`);
				ws.once("close", () => log(`viewer ${who} left`));
			});
		});
	});

	const listenHost = options.listen?.host ?? "127.0.0.1";
	await new Promise<void>((done, fail) => {
		http.once("error", fail);
		http.listen(options.listen?.port ?? 6080, listenHost, () => {
			http.off("error", fail);
			done();
		});
	});
	const address = http.address();
	if (address === null || typeof address === "string") throw new Error("view server has no TCP address");
	const shown = listenHost === "0.0.0.0" || listenHost === "::" ? "localhost" : listenHost;
	return {
		url: viewUrl(shown, address.port, token),
		host: listenHost,
		port: address.port,
		token,
		control,
		close: async () => {
			for (const ws of sockets) ws.terminate();
			wss.close();
			http.closeAllConnections();
			await new Promise<void>((done) => http.close(() => done()));
		},
	};
}

/** The page's link on `host`. The token is in the fragment, so the browser never sends it with the page request. */
export function viewUrl(host: string, port: number, token: string): string {
	return `http://${host.includes(":") ? `[${host}]` : host}:${port}/#${token}`;
}

async function serveHttp(
	request: IncomingMessage,
	response: ServerResponse,
	token: string,
	control: boolean,
	where: () => HostPort,
): Promise<void> {
	const url = new URL(request.url ?? "/", "http://view");
	const headers = {
		"Cache-Control": "no-store",
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
		"Content-Security-Policy":
			"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'",
	};
	const send = (status: number, type: string, body: string | Buffer) => {
		response.writeHead(status, { ...headers, "Content-Type": type });
		response.end(request.method === "HEAD" ? undefined : body);
	};
	if (request.method !== "GET" && request.method !== "HEAD") return send(405, "text/plain", "method not allowed\n");

	if (url.pathname === "/") return send(200, "text/html; charset=utf-8", await readFile(`${STATIC}view.html`));
	if (url.pathname === "/view.js") return send(200, "text/javascript", await readFile(`${STATIC}view.js`));
	if (url.pathname === "/session") {
		// The page asks this first, so that a wrong token gets a clear message instead of a failed WebSocket.
		const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
		if (!sameToken(bearer, token)) return send(403, "application/json", JSON.stringify({ error: "wrong token" }));
		const vnc = where();
		return send(200, "application/json", JSON.stringify({ control, vnc: `${vnc.host}:${vnc.port}` }));
	}
	if (url.pathname.startsWith("/novnc/")) {
		const file = resolve(NOVNC, `.${decodeURIComponent(url.pathname.slice("/novnc".length))}`);
		const inside = file.startsWith(`${NOVNC}${sep}core${sep}`) || file.startsWith(`${NOVNC}${sep}vendor${sep}`);
		if (inside && file.endsWith(".js")) {
			const body = await readFile(file).catch(() => undefined);
			if (body !== undefined) return send(200, "text/javascript", body);
		}
	}
	send(404, "text/plain", "not found\n");
}

function sameToken(given: string | null | undefined, token: string): boolean {
	if (given == null) return false;
	const a = Buffer.from(given);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** Pipe one viewer's WebSocket to its own connection to the VNC server, through the view-only filter unless `control`. */
function bridge(ws: WebSocket, vnc: HostPort, control: boolean, onConnect: () => void): void {
	const filter = control ? undefined : new ViewOnlyFilter();
	const tcp: Socket = connect(vnc.port, vnc.host);
	const early: Buffer[] = [];
	let connected = false;
	let closed = false;

	const close = (code: number, reason: string) => {
		if (closed) return;
		closed = true;
		tcp.destroy();
		// A close reason must fit in a control frame: 123 bytes.
		if (ws.readyState === ws.OPEN) ws.close(code, Buffer.from(reason).subarray(0, 123).toString());
	};

	tcp.setNoDelay(true);
	tcp.on("connect", () => {
		connected = true;
		onConnect();
		for (const chunk of early.splice(0)) tcp.write(chunk);
	});
	tcp.on("data", (chunk: Buffer) => {
		let out: Buffer;
		try {
			out = filter ? filter.fromServer(chunk) : chunk;
		} catch (error) {
			return close(1011, (error as Error).message);
		}
		if (out.length === 0) return;
		ws.send(out, { binary: true }, () => {
			if (tcp.isPaused() && ws.bufferedAmount < 1024 * 1024) tcp.resume();
		});
		// The VNC server can send far faster than a slow network takes it; stop reading until the viewer catches up.
		if (ws.bufferedAmount > 8 * 1024 * 1024) tcp.pause();
	});
	tcp.on("error", (error: NodeJS.ErrnoException) => {
		const what = connected ? "lost the VNC server at" : "cannot reach the VNC server at";
		close(1011, `${what} ${vnc.host}:${vnc.port}: ${error.code ?? error.message}`);
	});
	tcp.on("close", () => close(1000, "the VNC server closed the connection"));

	ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
		const chunk = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
		let out: Buffer;
		try {
			out = filter ? filter.fromViewer(chunk) : chunk;
		} catch (error) {
			return close(1008, (error as Error).message);
		}
		if (out.length === 0) return;
		if (connected) tcp.write(out);
		else early.push(out);
	});
	ws.on("close", () => {
		closed = true;
		tcp.destroy();
	});
	ws.on("error", () => close(1011, "WebSocket error"));
}

// RFB client-to-server message types (RFC 6143, and the extensions noVNC uses).
const SET_PIXEL_FORMAT = 0;
const SET_ENCODINGS = 2;
const FRAMEBUFFER_UPDATE_REQUEST = 3;
const KEY_EVENT = 4;
const POINTER_EVENT = 5;
const CLIENT_CUT_TEXT = 6;
const ENABLE_CONTINUOUS_UPDATES = 150;
const FENCE = 248;
const XVP = 250;
const SET_DESKTOP_SIZE = 251;
const QEMU = 255;

// Pseudo-encodings a view-only viewer may not announce: each would let it send a message whose length the filter
// would have to learn from the server (ExtendedMouseButtons, QEMU extended keys), or power off the machine (XVP).
const WITHHELD_ENCODINGS = new Set([-316, -258, -309]);

/**
 * Enforces view-only on an RFB 3.7 or 3.8 connection, as a filter on both directions. Toward the server it passes only
 * the messages that ask for and tune the screen updates, dropping input, clipboard, resize and power messages; it
 * closes the connection on any message it does not know, since it cannot know its length. Toward the viewer it offers
 * only the "None" security type, so that the handshake has a shape it can follow.
 */
export class ViewOnlyFilter {
	#viewer: "version" | "security" | "init" | "messages" = "version";
	#server: "version" | "security" | "pass" = "version";
	#fromViewer = Buffer.alloc(0);
	#fromServer = Buffer.alloc(0);
	#skip = 0;
	/** How many messages the filter has dropped, such as key presses and pointer moves. */
	dropped = 0;

	/** Bytes from the viewer; returns what may go on to the VNC server. Throws when the connection must close. */
	fromViewer(chunk: Buffer): Buffer {
		const out: Buffer[] = [];
		let data = this.#fromViewer.length > 0 ? Buffer.concat([this.#fromViewer, chunk]) : chunk;
		for (;;) {
			if (this.#skip > 0) {
				const n = Math.min(this.#skip, data.length);
				this.#skip -= n;
				data = data.subarray(n);
				if (this.#skip > 0) break;
			}
			if (data.length === 0) break;
			const used = this.#viewerStep(data, out);
			if (used === undefined) break;
			data = data.subarray(used);
		}
		// Only messages short enough to pass whole wait here: at most a SetEncodings, 4 + 4 × 65535 bytes.
		this.#fromViewer = Buffer.from(data);
		return Buffer.concat(out);
	}

	/** Bytes from the VNC server; returns what may go on to the viewer. Throws when the connection must close. */
	fromServer(chunk: Buffer): Buffer {
		if (this.#server === "pass") return chunk;
		let data = this.#fromServer.length > 0 ? Buffer.concat([this.#fromServer, chunk]) : chunk;
		const out: Buffer[] = [];
		if (this.#server === "version") {
			if (data.length < 12) return this.#keep(data, out);
			const version = data.subarray(0, 12).toString("latin1");
			const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(version);
			if (match === null || Number(match[1]) !== 3 || Number(match[2]) < 7) {
				throw new Error(`view-only needs RFB 3.7 or later; the VNC server speaks ${JSON.stringify(version)}`);
			}
			out.push(data.subarray(0, 12));
			data = data.subarray(12);
			this.#server = "security";
		}
		if (this.#server === "security") {
			if (data.length < 1) return this.#keep(data, out);
			const count = data[0] ?? 0;
			if (count === 0) {
				// The server refuses the connection and says why; let the viewer read the reason.
				this.#server = "pass";
				out.push(data);
				return this.#keep(Buffer.alloc(0), out);
			}
			if (data.length < 1 + count) return this.#keep(data, out);
			const types = [...data.subarray(1, 1 + count)];
			if (!types.includes(1)) {
				throw new Error(
					`the VNC server wants a password (security types ${types.join(", ")}); view-only needs None`,
				);
			}
			out.push(Buffer.from([1, 1]));
			data = data.subarray(1 + count);
			this.#server = "pass";
		}
		out.push(data);
		return this.#keep(Buffer.alloc(0), out);
	}

	#keep(rest: Buffer, out: Buffer[]): Buffer {
		this.#fromServer = Buffer.from(rest);
		return Buffer.concat(out);
	}

	/**
	 * Handle the step at the front of `data`, adding what passes to `out`. Returns the bytes used, or undefined to wait
	 * for more. A dropped message uses none and sets `#skip` instead, since it may not all have arrived.
	 */
	#viewerStep(data: Buffer, out: Buffer[]): number | undefined {
		switch (this.#viewer) {
			case "version": {
				if (data.length < 12) return undefined;
				const version = data.subarray(0, 12).toString("latin1");
				if (version !== "RFB 003.008\n" && version !== "RFB 003.007\n") {
					throw new Error(`view-only needs RFB 3.7 or 3.8; the viewer asked for ${JSON.stringify(version)}`);
				}
				out.push(data.subarray(0, 12));
				this.#viewer = "security";
				return 12;
			}
			case "security":
				if (data[0] !== 1) throw new Error(`the viewer chose security type ${data[0]}; view-only allows only None`);
				out.push(data.subarray(0, 1));
				this.#viewer = "init";
				return 1;
			case "init":
				// ClientInit's one byte is the shared flag. Always share, so a viewer cannot disconnect the others.
				out.push(Buffer.from([1]));
				this.#viewer = "messages";
				return 1;
			case "messages":
				return this.#message(data, out);
		}
	}

	#message(data: Buffer, out: Buffer[]): number | undefined {
		const pass = (length: number) => {
			if (data.length < length) return undefined;
			out.push(data.subarray(0, length));
			return length;
		};
		const drop = (length: number) => {
			this.dropped++;
			this.#skip = length;
			return 0;
		};
		const type = data[0] ?? -1;
		switch (type) {
			case SET_PIXEL_FORMAT:
				return pass(20);
			case SET_ENCODINGS: {
				if (data.length < 4) return undefined;
				const length = 4 + 4 * data.readUInt16BE(2);
				if (data.length < length) return undefined;
				const kept: number[] = [];
				for (let offset = 4; offset < length; offset += 4) {
					const encoding = data.readInt32BE(offset);
					if (!WITHHELD_ENCODINGS.has(encoding)) kept.push(encoding);
				}
				const message = Buffer.alloc(4 + 4 * kept.length);
				message.writeUInt8(SET_ENCODINGS, 0);
				message.writeUInt16BE(kept.length, 2);
				kept.forEach((encoding, i) => {
					message.writeInt32BE(encoding, 4 + 4 * i);
				});
				out.push(message);
				return length;
			}
			case FRAMEBUFFER_UPDATE_REQUEST:
			case ENABLE_CONTINUOUS_UPDATES:
				return pass(10);
			case FENCE:
				return data.length < 9 ? undefined : pass(9 + (data[8] ?? 0));
			case KEY_EVENT:
				return drop(8);
			case POINTER_EVENT:
				return drop(6);
			case XVP:
				return drop(4);
			case CLIENT_CUT_TEXT:
				return data.length < 8 ? undefined : drop(8 + Math.abs(data.readInt32BE(4)));
			case SET_DESKTOP_SIZE:
				return data.length < 8 ? undefined : drop(8 + 16 * (data[6] ?? 0));
			case QEMU:
				if (data.length < 2) return undefined;
				if (data[1] === 0) return drop(12);
				throw new Error(`unknown QEMU message ${data[1]} from the viewer`);
			default:
				throw new Error(`unknown RFB message type ${type} from the viewer`);
		}
	}
}
