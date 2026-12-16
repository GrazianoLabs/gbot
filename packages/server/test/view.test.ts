// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { request } from "node:http";
import { fakeDesktop, fakeVncServer } from "@gbot/computer";
import { afterEach, describe, expect, it } from "vitest";
import { startViewServer, ViewOnlyFilter, type ViewServer } from "../src/index.ts";
import { rfbViewer } from "./fixtures/rfb-viewer.ts";

const encodings = (...values: number[]) => {
	const message = Buffer.alloc(4 + 4 * values.length);
	message.writeUInt8(2, 0);
	message.writeUInt16BE(values.length, 2);
	values.forEach((value, i) => {
		message.writeInt32BE(value, 4 + 4 * i);
	});
	return message;
};
const pointer = Buffer.from([5, 1, 0, 10, 0, 20]);
const key = Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0x0d]);
const cutText = Buffer.concat([Buffer.from([6, 0, 0, 0, 0, 0, 0, 5]), Buffer.from("hello")]);
const updateRequest = Buffer.from([3, 1, 0, 0, 0, 0, 5, 0, 3, 32]);
const pixelFormat = Buffer.from([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0]);
const handshake = Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([1, 0])]);

describe("ViewOnlyFilter", () => {
	it("offers the viewer only the None security type", () => {
		const filter = new ViewOnlyFilter();
		expect(filter.fromServer(Buffer.from("RFB 003.0"))).toEqual(Buffer.alloc(0));
		expect(filter.fromServer(Buffer.from("08\n\x02\x10"))).toEqual(Buffer.from("RFB 003.008\n"));
		expect(filter.fromServer(Buffer.from([1, 0, 0, 0, 0]))).toEqual(Buffer.from([1, 1, 0, 0, 0, 0]));
		expect(filter.fromServer(Buffer.from("anything after the handshake"))).toEqual(
			Buffer.from("anything after the handshake"),
		);
	});

	it("refuses servers that need a password or speak RFB 3.3", () => {
		const password = new ViewOnlyFilter();
		password.fromServer(Buffer.from("RFB 003.008\n"));
		expect(() => password.fromServer(Buffer.from([1, 2]))).toThrow("the VNC server wants a password");
		expect(() => new ViewOnlyFilter().fromServer(Buffer.from("RFB 003.003\n"))).toThrow("needs RFB 3.7 or later");
	});

	it("passes what the viewer needs to see the screen and drops its input", () => {
		const filter = new ViewOnlyFilter();
		const input = Buffer.concat([
			handshake,
			pixelFormat,
			encodings(7, -316, 0, -309, -258, -223),
			key,
			pointer,
			cutText,
			Buffer.from([255, 0, 0, 1, 0, 0, 0, 0x41, 0, 0, 0, 30]), // QEMU extended key event
			Buffer.from([251, 0, 5, 0, 3, 32, 1, 0, ...Buffer.alloc(16)]), // SetDesktopSize, one screen
			updateRequest,
		]);
		const expected = Buffer.concat([
			Buffer.from("RFB 003.008\n"),
			Buffer.from([1, 1]), // the shared flag is forced on
			pixelFormat,
			encodings(7, 0, -223),
			updateRequest,
		]);
		expect(filter.fromViewer(input)).toEqual(expected);
		expect(filter.dropped).toBe(5);

		// The same bytes one at a time give the same result.
		const slow = new ViewOnlyFilter();
		const out = [...input].map((byte) => slow.fromViewer(Buffer.from([byte])));
		expect(Buffer.concat(out)).toEqual(expected);
		expect(slow.dropped).toBe(5);
	});

	it("closes on messages it cannot measure and on other security types", () => {
		expect(() => new ViewOnlyFilter().fromViewer(Buffer.concat([handshake, Buffer.from([99])]))).toThrow(
			"unknown RFB message type 99",
		);
		expect(() => new ViewOnlyFilter().fromViewer(Buffer.from("RFB 003.008\n\x02"))).toThrow("security type 2");
		expect(() => new ViewOnlyFilter().fromViewer(Buffer.from("RFB 003.003\n"))).toThrow("needs RFB 3.7 or 3.8");
	});
});

describe("startViewServer", () => {
	const cleanup: (() => Promise<void>)[] = [];
	afterEach(async () => {
		for (const close of cleanup.splice(0).reverse()) await close();
	});

	async function setup(control = false) {
		const desktop = fakeDesktop({ width: 320, height: 200 });
		const vnc = await fakeVncServer(desktop);
		cleanup.push(() => vnc.close());
		const view = await startViewServer({ vnc, listen: { host: "127.0.0.1", port: 0 }, control });
		cleanup.push(() => view.close());
		return { desktop, vnc, view, ws: `ws://127.0.0.1:${view.port}/websockify?token=${view.token}` };
	}

	it("serves the page, noVNC and the session, and only with the token", async () => {
		const { view } = await setup();
		expect(view.url).toBe(`http://127.0.0.1:${view.port}/#${view.token}`);
		expect(view.token).toMatch(/^[\w-]{22}$/);
		const page = await get(view, "/");
		expect(page.status).toBe(200);
		expect(page.body).toContain('<script type="module" src="/view.js">');
		expect(page.headers["content-security-policy"]).toContain("default-src 'self'");
		expect((await get(view, "/view.js")).body).toContain('import RFB from "/novnc/core/rfb.js"');
		expect((await get(view, "/novnc/core/rfb.js")).status).toBe(200);
		expect((await get(view, "/novnc/vendor/pako/lib/zlib/inflate.js")).status).toBe(200);
		expect((await get(view, "/novnc/%2e%2e/package.json")).status).toBe(404);
		expect((await get(view, "/novnc/core/../../../package.json")).status).toBe(404);
		expect((await get(view, "/session")).status).toBe(403);
		const session = await get(view, "/session", { Authorization: `Bearer ${view.token}` });
		expect(JSON.parse(session.body)).toEqual({ control: false, vnc: expect.stringMatching(/^127\.0\.0\.1:\d+$/) });
		await expect(rfbViewer(`ws://127.0.0.1:${view.port}/websockify?token=wrong`)).rejects.toThrow("HTTP 403");
		await expect(rfbViewer(`ws://127.0.0.1:${view.port}/websockify`)).rejects.toThrow("HTTP 403");
	});

	it("shows the screen live and keeps the viewer's hands off it", async () => {
		const { desktop, vnc, ws } = await setup();
		const viewer = await rfbViewer(ws, [0, -316, -258]);
		expect([viewer.name, viewer.width, viewer.height]).toEqual(["gbot fake desktop", 320, 200]);
		expect(await viewer.frame()).toEqual([{ x: 0, y: 0, width: 320, height: 200 }]);

		// An incremental request is answered when the screen changes: here, the pointer moves to (100, 50).
		const next = viewer.frame(true);
		await desktop.move([100, 50], undefined as never);
		const [rect] = await next;
		expect(rect).toEqual({ x: 95, y: 45, width: 71, height: 61 }); // from the old pointer at (160, 100) to the new

		viewer.pointer(10, 20, 1);
		viewer.key(0xff0d, true);
		await viewer.frame(); // the VNC server has read everything sent before this request
		expect(vnc.inputs).toEqual([]);
		viewer.close();
	});

	it("passes input through with control", async () => {
		const { vnc, ws } = await setup(true);
		const viewer = await rfbViewer(ws);
		viewer.pointer(10, 20, 1);
		viewer.key(0xff0d, true);
		await viewer.frame();
		expect(vnc.inputs).toEqual(["pointer 10,20 buttons 1", "key down 0xff0d"]);
		viewer.close();
	});

	it("tells the viewer when the VNC server is not there", async () => {
		const view = await startViewServer({ vnc: { host: "127.0.0.1", port: 1 }, listen: { port: 0 } });
		cleanup.push(() => view.close());
		const viewer = rfbViewer(`ws://127.0.0.1:${view.port}/websockify?token=${view.token}`);
		await expect(viewer).rejects.toThrow(
			"connection closed: 1011 cannot reach the VNC server at 127.0.0.1:1: ECONNREFUSED",
		);
	});

	it("disconnects a viewer that sends what the filter cannot follow", async () => {
		const { ws } = await setup();
		const viewer = await rfbViewer(ws);
		viewer.send(Buffer.from([99]));
		expect(await viewer.closed).toEqual({ code: 1008, reason: "unknown RFB message type 99 from the viewer" });
	});
});

function get(view: ViewServer, path: string, headers: Record<string, string> = {}) {
	return new Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }>(
		(resolve, reject) => {
			const req = request({ host: "127.0.0.1", port: view.port, path, headers }, (response) => {
				let body = "";
				response.on("data", (chunk: Buffer) => {
					body += chunk.toString();
				});
				response.on("end", () => resolve({ status: response.statusCode ?? 0, body, headers: response.headers }));
			});
			req.on("error", reject);
			req.end();
		},
	);
}
