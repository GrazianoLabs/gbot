// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { createServer, type Socket } from "node:net";
import type { FakeDesktop } from "./fake-desktop.ts";

export interface FakeVncServerOptions {
	/** Default `127.0.0.1`. */
	readonly host?: string;
	/** Default 0, a free port. */
	readonly port?: number;
	/** The desktop name viewers show; default `gbot fake desktop`. */
	readonly name?: string;
}

export interface FakeVncServer {
	readonly host: string;
	readonly port: number;
	/** Every input event a viewer sent, one line each, such as `pointer 10,20 buttons 1` or `key down 0xff0d`. */
	readonly inputs: readonly string[];
	close(): Promise<void>;
}

/**
 * A VNC server that shows a `FakeDesktop`, so that `gbot view` and its tests can run without a desktop VM. It speaks
 * RFB 3.8 with no password and sends raw rectangles of what changed. It records viewers' input instead of acting on it.
 */
export async function fakeVncServer(desktop: FakeDesktop, options: FakeVncServerOptions = {}): Promise<FakeVncServer> {
	const inputs: string[] = [];
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
		serve(socket, desktop, options.name ?? "gbot fake desktop", inputs);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("fake VNC server has no TCP address");
	return {
		host: address.address,
		port: address.port,
		inputs,
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

interface PixelFormat {
	readonly bigEndian: boolean;
	readonly shifts: readonly [number, number, number];
}

function serve(socket: Socket, desktop: FakeDesktop, name: string, inputs: string[]): void {
	const { width, height } = desktop;
	let state: "version" | "security" | "init" | "messages" = "version";
	let buffered: Buffer = Buffer.alloc(0);
	let format: PixelFormat = { bigEndian: false, shifts: [16, 8, 0] };
	let sent: Uint8Array | undefined; // the screen as the viewer last got it, RGB
	let wanted = false;

	const stop = desktop.onChange(() => update());
	socket.on("close", stop);
	socket.write("RFB 003.008\n");

	function frame(): Uint8Array {
		const rgb = new Uint8Array(width * height * 3);
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) rgb.set(desktop.pixel(x, y), (y * width + x) * 3);
		}
		return rgb;
	}

	function update(full = false): void {
		if (!wanted || socket.destroyed) return;
		const now = frame();
		const [x0, y0, x1, y1] = full || sent === undefined ? [0, 0, width - 1, height - 1] : changedBox(sent, now);
		if (x0 > x1) return; // nothing changed; answer the request when something does
		wanted = false;
		sent = now;
		const w = x1 - x0 + 1;
		const h = y1 - y0 + 1;
		const message = Buffer.alloc(16 + w * h * 4);
		message.writeUInt8(0, 0); // FramebufferUpdate
		message.writeUInt16BE(1, 2);
		message.writeUInt16BE(x0, 4);
		message.writeUInt16BE(y0, 6);
		message.writeUInt16BE(w, 8);
		message.writeUInt16BE(h, 10);
		message.writeInt32BE(0, 12); // raw
		let offset = 16;
		for (let y = y0; y <= y1; y++) {
			for (let x = x0; x <= x1; x++) {
				const i = (y * width + x) * 3;
				const value =
					(((now[i] ?? 0) << format.shifts[0]) |
						((now[i + 1] ?? 0) << format.shifts[1]) |
						((now[i + 2] ?? 0) << format.shifts[2])) >>>
					0;
				if (format.bigEndian) message.writeUInt32BE(value, offset);
				else message.writeUInt32LE(value, offset);
				offset += 4;
			}
		}
		socket.write(message);
	}

	function changedBox(before: Uint8Array, after: Uint8Array): [number, number, number, number] {
		let [x0, y0, x1, y1] = [width, height, -1, -1];
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				const i = (y * width + x) * 3;
				if (before[i] === after[i] && before[i + 1] === after[i + 1] && before[i + 2] === after[i + 2]) continue;
				x0 = Math.min(x0, x);
				x1 = Math.max(x1, x);
				y0 = Math.min(y0, y);
				y1 = Math.max(y1, y);
			}
		}
		return [x0, y0, x1, y1];
	}

	function fail(reason: string): void {
		socket.destroy(new Error(reason));
	}

	/** Handle one step of input at the front of `data`; return the bytes it used, or 0 to wait for more. */
	function step(data: Buffer): number {
		switch (state) {
			case "version":
				if (data.length < 12) return 0;
				state = "security";
				socket.write(Buffer.from([1, 1])); // one security type: None
				return 12;
			case "security":
				if (data[0] !== 1) fail(`viewer chose security type ${data[0]}, not None`);
				state = "init";
				socket.write(Buffer.alloc(4)); // SecurityResult: OK
				return 1;
			case "init": {
				state = "messages";
				const init = Buffer.alloc(24 + Buffer.byteLength(name));
				init.writeUInt16BE(width, 0);
				init.writeUInt16BE(height, 2);
				init.set([32, 24, 0, 1], 4); // 32 bits per pixel, depth 24, little-endian, true colour
				init.writeUInt16BE(255, 8);
				init.writeUInt16BE(255, 10);
				init.writeUInt16BE(255, 12);
				init.set([16, 8, 0], 14);
				init.writeUInt32BE(Buffer.byteLength(name), 20);
				init.write(name, 24);
				socket.write(init);
				return 1;
			}
			case "messages":
				return message(data);
		}
	}

	function message(data: Buffer): number {
		const need = (length: number) => (data.length >= length ? length : 0);
		switch (data[0]) {
			case 0: {
				// SetPixelFormat
				if (data.length < 20) return 0;
				const [bitsPerPixel, , bigEndian, trueColour] = data.subarray(4, 8);
				if (bitsPerPixel !== 32 || trueColour !== 1) fail("only 32-bit true colour is supported");
				format = { bigEndian: bigEndian !== 0, shifts: [data[14] ?? 16, data[15] ?? 8, data[16] ?? 0] };
				sent = undefined; // resend everything in the new format
				return 20;
			}
			case 2: // SetEncodings: raw is the only one this server sends, and every viewer accepts it
				return data.length < 4 ? 0 : need(4 + 4 * data.readUInt16BE(2));
			case 3: {
				// FramebufferUpdateRequest
				if (data.length < 10) return 0;
				wanted = true;
				update(data[1] === 0);
				return 10;
			}
			case 4: {
				if (data.length < 8) return 0;
				inputs.push(`key ${data[1] ? "down" : "up"} 0x${data.readUInt32BE(4).toString(16)}`);
				return 8;
			}
			case 5: {
				if (data.length < 6) return 0;
				inputs.push(`pointer ${data.readUInt16BE(2)},${data.readUInt16BE(4)} buttons ${data[1]}`);
				return 6;
			}
			case 6: {
				if (data.length < 8) return 0;
				const length = Math.abs(data.readInt32BE(4));
				if (data.length < 8 + length) return 0;
				inputs.push(`clipboard ${JSON.stringify(data.subarray(8, 8 + length).toString("latin1"))}`);
				return 8 + length;
			}
			case 150: // EnableContinuousUpdates
				return need(10);
			case 248: // Fence
				return data.length < 9 ? 0 : need(9 + (data[8] ?? 0));
			default:
				fail(`unsupported RFB message type ${data[0]}`);
				return data.length;
		}
	}

	socket.on("data", (chunk: Buffer) => {
		buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
		while (buffered.length > 0 && !socket.destroyed) {
			const used = step(buffered);
			if (used === 0) break;
			buffered = buffered.subarray(used);
		}
	});
}
