// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { WebSocket } from "ws";

export interface Rect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** A scripted VNC viewer that talks RFB 3.8 over a WebSocket, as noVNC does. It asks only for raw rectangles. */
export interface RfbViewer {
	readonly name: string;
	readonly width: number;
	readonly height: number;
	/** Ask for the screen and wait for the next update; returns its rectangles. */
	frame(incremental?: boolean): Promise<Rect[]>;
	pointer(x: number, y: number, buttons: number): void;
	key(keysym: number, down: boolean): void;
	send(bytes: Buffer): void;
	readonly closed: Promise<{ code: number; reason: string }>;
	close(): void;
}

export async function rfbViewer(url: string, encodings: readonly number[] = [0]): Promise<RfbViewer> {
	const ws = new WebSocket(url);
	let buffered = Buffer.alloc(0);
	let wake: (() => void) | undefined;
	let closeInfo: { code: number; reason: string } | undefined;
	const closed = new Promise<{ code: number; reason: string }>((resolve) => {
		ws.on("close", (code, reason) => {
			closeInfo = { code, reason: reason.toString() };
			resolve(closeInfo);
			wake?.();
		});
	});

	ws.on("message", (data: Buffer) => {
		buffered = Buffer.concat([buffered, data]);
		wake?.();
	});
	await new Promise<void>((resolve, reject) => {
		ws.once("open", () => resolve());
		ws.once("error", reject);
		ws.once("unexpected-response", (_request, response) => reject(new Error(`HTTP ${response.statusCode}`)));
	});

	async function read(n: number): Promise<Buffer> {
		while (buffered.length < n) {
			if (closeInfo) throw new Error(`connection closed: ${closeInfo.code} ${closeInfo.reason}`);
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
		}
		const out = buffered.subarray(0, n);
		buffered = buffered.subarray(n);
		return out;
	}
	const send = (bytes: Buffer) => ws.send(bytes);

	const version = (await read(12)).toString("latin1");
	if (!version.startsWith("RFB 003.")) throw new Error(`not an RFB server: ${JSON.stringify(version)}`);
	send(Buffer.from("RFB 003.008\n"));
	const count = (await read(1))[0] ?? 0;
	const types = [...(await read(count))];
	if (!types.includes(1)) throw new Error(`no None security type in ${types.join(",")}`);
	send(Buffer.from([1]));
	if ((await read(4)).readUInt32BE(0) !== 0) throw new Error("security handshake failed");
	send(Buffer.from([1])); // ClientInit: shared
	const init = await read(24);
	const name = (await read(init.readUInt32BE(20))).toString("utf8");
	const width = init.readUInt16BE(0);
	const height = init.readUInt16BE(2);

	const setEncodings = Buffer.alloc(4 + 4 * encodings.length);
	setEncodings.writeUInt8(2, 0);
	setEncodings.writeUInt16BE(encodings.length, 2);
	encodings.forEach((encoding, i) => {
		setEncodings.writeInt32BE(encoding, 4 + 4 * i);
	});
	send(setEncodings);

	return {
		name,
		width,
		height,
		closed,
		send,
		close: () => ws.close(),
		frame: async (incremental = false) => {
			const request = Buffer.alloc(10);
			request.set([3, incremental ? 1 : 0]);
			request.writeUInt16BE(width, 6);
			request.writeUInt16BE(height, 8);
			send(request);
			const header = await read(4);
			if (header[0] !== 0) throw new Error(`expected a FramebufferUpdate, got message ${header[0]}`);
			const rects: Rect[] = [];
			for (let i = header.readUInt16BE(2); i > 0; i--) {
				const rect = await read(12);
				const r = {
					x: rect.readUInt16BE(0),
					y: rect.readUInt16BE(2),
					width: rect.readUInt16BE(4),
					height: rect.readUInt16BE(6),
				};
				if (rect.readInt32BE(8) !== 0) throw new Error(`expected raw encoding, got ${rect.readInt32BE(8)}`);
				await read(r.width * r.height * 4);
				rects.push(r);
			}
			return rects;
		},
		pointer: (x, y, buttons) => {
			const message = Buffer.alloc(6);
			message.set([5, buttons]);
			message.writeUInt16BE(x, 2);
			message.writeUInt16BE(y, 4);
			send(message);
		},
		key: (keysym, down) => {
			const message = Buffer.alloc(8);
			message.set([4, down ? 1 : 0]);
			message.writeUInt32BE(keysym, 4);
			send(message);
		},
	};
}
