// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { crc32, deflateSync } from "node:zlib";
import type { Desktop, Point } from "./computer-use.ts";

export interface FakeDesktopOptions {
	/** Default 1280. */
	readonly width?: number;
	/** Default 800. */
	readonly height?: number;
}

/** A `Desktop` with no screen, for examples and tests that run offline. */
export interface FakeDesktop extends Desktop {
	readonly width: number;
	readonly height: number;
	/** Every action so far, one line each, such as `left_click 640,400` or `type "hello"`. */
	readonly actions: readonly string[];
	/** Make the next action fail with this message, as a real desktop's command might. */
	failNext(message: string): void;
	/** The colour of a pixel on the screen as it is now, as `[r, g, b]`. */
	pixel(x: number, y: number): readonly [number, number, number];
	/** Call `listener` after each action that changes the screen. Returns a function that stops the calls. */
	onChange(listener: () => void): () => void;
}

/**
 * A desktop that only records what was done to it. Its screenshots are real PNGs: a plain screen that turns from grey
 * to blue after the first click, with a dark square at the pointer, so a scripted model can see its actions land.
 */
export function fakeDesktop(options: FakeDesktopOptions = {}): FakeDesktop {
	const width = options.width ?? 1280;
	const height = options.height ?? 800;
	const actions: string[] = [];
	let cursor: Point = [Math.floor(width / 2), Math.floor(height / 2)];
	let clicked = false;
	let failure: string | undefined;
	const listeners = new Set<() => void>();
	const changed = () => {
		for (const listener of listeners) listener();
	};

	function act(line: string): void {
		if (failure !== undefined) {
			const message = failure;
			failure = undefined;
			throw new Error(message);
		}
		actions.push(line);
	}
	const point = (p: Point) => `${p[0]},${p[1]}`;
	const held = (modifiers: readonly string[]) => (modifiers.length > 0 ? ` holding ${modifiers.join("+")}` : "");
	const pixel = (x: number, y: number): readonly [number, number, number] => {
		if (Math.abs(x - cursor[0]) <= 5 && Math.abs(y - cursor[1]) <= 5) return [32, 32, 32];
		return clicked ? [70, 110, 200] : [200, 200, 200];
	};
	const render = () => encodePng(width, height, pixel);

	return {
		width,
		height,
		actions,
		failNext: (message) => {
			failure = message;
		},
		pixel,
		onChange: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		screenshot: async () => {
			act("screenshot");
			return render().toString("base64");
		},
		zoom: async (region) => {
			act(`zoom ${region.join(",")}`);
			return render().toString("base64");
		},
		click: async (button, count, at, modifiers) => {
			const name = count === 1 ? `${button}_click` : count === 2 ? "double_click" : "triple_click";
			act(`${name} ${point(at ?? cursor)}${held(modifiers)}`);
			if (at !== undefined) cursor = at;
			clicked = true;
			changed();
		},
		drag: async (from, to, modifiers) => {
			act(`left_click_drag ${point(from)} to ${point(to)}${held(modifiers)}`);
			cursor = to;
			changed();
		},
		move: async (to) => {
			act(`mouse_move ${point(to)}`);
			cursor = to;
			changed();
		},
		leftButton: async (down) => {
			act(down ? "left_mouse_down" : "left_mouse_up");
		},
		cursor: async () => {
			act("cursor_position");
			return cursor;
		},
		scroll: async (direction, amount, at, modifiers) => {
			act(`scroll ${direction} ${amount} at ${point(at ?? cursor)}${held(modifiers)}`);
			if (at !== undefined) {
				cursor = at;
				changed();
			}
		},
		type: async (text) => {
			act(`type ${JSON.stringify(text)}`);
		},
		key: async (keys, repeat) => {
			act(`key ${keys}${repeat > 1 ? ` x${repeat}` : ""}`);
		},
		holdKey: async (keys, seconds) => {
			act(`hold_key ${keys} ${seconds}s`);
		},
	};
}

/** A minimal RGB PNG encoder: one IDAT chunk, no filtering. */
export function encodePng(width: number, height: number, pixel: (x: number, y: number) => readonly number[]): Buffer {
	const raw = Buffer.alloc((width * 3 + 1) * height);
	for (let y = 0; y < height; y++) {
		const row = y * (width * 3 + 1);
		for (let x = 0; x < width; x++) {
			const [r, g, b] = pixel(x, y);
			raw[row + 1 + x * 3] = r ?? 0;
			raw[row + 2 + x * 3] = g ?? 0;
			raw[row + 3 + x * 3] = b ?? 0;
		}
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB, deflate, no filter, no interlace
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function chunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
}
