// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A scripted VNC viewer for the example: it connects through the view server's WebSocket as the page does, keeps
// asking for screen updates and counts them, and can send a pointer move or a key press. It asks only for raw
// rectangles, which every VNC server can send.
import { WebSocket } from "ws";

export interface Viewer {
	readonly name: string;
	readonly width: number;
	readonly height: number;
	/** Screen updates received so far. */
	readonly updates: number;
	pointer(x: number, y: number, buttons: number): void;
	key(keysym: number, down: boolean): void;
	/** Ask for the whole screen and wait for it: the VNC server has then read everything sent before. */
	sync(): Promise<void>;
	close(): void;
}

export async function connectViewer(url: string): Promise<Viewer> {
	const ws = new WebSocket(url);
	let buffered = Buffer.alloc(0);
	let wake: (() => void) | undefined;
	let closed: string | undefined;
	ws.on("message", (data: Buffer) => {
		buffered = Buffer.concat([buffered, data]);
		wake?.();
	});
	ws.on("close", (code, reason) => {
		closed = `${code} ${reason.toString()}`.trim();
		wake?.();
	});
	await new Promise<void>((resolve, reject) => {
		ws.once("open", () => resolve());
		ws.once("error", reject);
	});
	async function read(n: number): Promise<Buffer> {
		while (buffered.length < n) {
			if (closed !== undefined) throw new Error(`the view server closed the connection: ${closed}`);
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
		}
		const out = buffered.subarray(0, n);
		buffered = buffered.subarray(n);
		return out;
	}
	const send = (bytes: Buffer | Uint8Array) => ws.send(bytes);
	const request = (incremental: boolean) => {
		const message = Buffer.alloc(10);
		message.set([3, incremental ? 1 : 0]);
		message.writeUInt16BE(width, 6);
		message.writeUInt16BE(height, 8);
		send(message);
	};

	// The RFB 3.8 handshake, with no password: the view server offers only that.
	await read(12);
	send(Buffer.from("RFB 003.008\n"));
	await read((await read(1))[0] ?? 0);
	send(Buffer.from([1]));
	await read(4);
	send(Buffer.from([1])); // shared
	const init = await read(24);
	const width = init.readUInt16BE(0);
	const height = init.readUInt16BE(2);
	const bytesPerPixel = (init[4] ?? 32) / 8;
	const name = (await read(init.readUInt32BE(20))).toString("utf8");
	send(Buffer.from([2, 0, 0, 1, 0, 0, 0, 0])); // SetEncodings: raw only

	let updates = 0;
	let waiting: (() => void) | undefined;
	// Read what the server sends, and ask for the next change after each update, as a viewer does.
	void (async () => {
		try {
			for (;;) {
				const type = (await read(1))[0];
				if (type === 0) {
					const rects = (await read(3)).readUInt16BE(1);
					let whole = false;
					for (let i = 0; i < rects; i++) {
						const rect = await read(12);
						const [w, h] = [rect.readUInt16BE(4), rect.readUInt16BE(6)];
						whole ||= w === width && h === height;
						await read(w * h * bytesPerPixel);
					}
					updates++;
					// Only a request for the whole screen gets the whole screen; smaller updates answer earlier requests.
					if (whole) waiting?.();
					request(true);
				} else if (type === 1) {
					await read(6 * (await read(5)).readUInt16BE(3)); // colour map entries
				} else if (type === 2) {
					// bell
				} else if (type === 3) {
					await read((await read(7)).readUInt32BE(3)); // the screen's clipboard
				} else {
					throw new Error(`unexpected server message ${type}`);
				}
			}
		} catch {
			waiting?.();
		}
	})();
	// Wait for the first whole screen, so that each later sync() is the only request for one in flight.
	await new Promise<void>((resolve) => {
		waiting = resolve;
		request(false);
	});

	return {
		name,
		width,
		height,
		get updates() {
			return updates;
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
		sync: () =>
			new Promise<void>((resolve) => {
				waiting = resolve;
				request(false);
			}),
		close: () => ws.close(),
	};
}
