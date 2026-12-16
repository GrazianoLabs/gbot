// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Desktop, MouseButton, Point, ScrollDirection } from "./computer-use.ts";

export interface XdotoolDesktopOptions {
	/** The X display; default `:0`, where the desktop image's screen runs. */
	readonly display?: string;
	/** Milliseconds between typed characters; default 12. */
	readonly typingDelayMs?: number;
}

const BUTTONS: Readonly<Record<MouseButton, string>> = { left: "1", middle: "2", right: "3" };
const WHEEL: Readonly<Record<ScrollDirection, string>> = { up: "4", down: "5", left: "6", right: "7" };

/**
 * The screen of a machine with an X display, worked through xdotool and captured with ImageMagick's `import`, both
 * run in `env` like any other command. The desktop image (`setup.sh desktop`) has both, on display `:0`.
 */
export function xdotoolDesktop(env: ExecutionEnv | undefined, options: XdotoolDesktopOptions = {}): Desktop {
	if (env === undefined) throw new Error("computer use needs the agent's computer; open the AgentHost with an env");
	const display = options.display ?? ":0";
	const commands = xdotoolCommands({ typingDelayMs: options.typingDelayMs ?? 12 });

	async function run(argv: readonly string[], context: Context): Promise<string> {
		let output = "";
		const result = await env!.exec(
			argv,
			{
				env: { DISPLAY: display },
				onOutput: (chunk: string) => {
					output += chunk;
				},
			},
			context,
		);
		if (!result.ok) throw new Error(`${argv[0]} could not run: ${result.error.message}`);
		if (result.value.exitCode !== 0) {
			throw new Error(`${argv[0]} failed with exit code ${result.value.exitCode}: ${output.trim().slice(-500)}`);
		}
		return output;
	}

	return {
		screenshot: async (context) => (await run(commands.screenshot(), context)).trim(),
		zoom: async (region, context) => (await run(commands.zoom(region), context)).trim(),
		click: async (button, count, at, modifiers, context) => {
			await run(commands.click(button, count, at, modifiers), context);
		},
		drag: async (from, to, modifiers, context) => {
			await run(commands.drag(from, to, modifiers), context);
		},
		move: async (to, context) => {
			await run(commands.move(to), context);
		},
		leftButton: async (down, context) => {
			await run(commands.leftButton(down), context);
		},
		cursor: async (context) => parseCursor(await run(commands.cursor(), context)),
		scroll: async (direction, amount, at, modifiers, context) => {
			await run(commands.scroll(direction, amount, at, modifiers), context);
		},
		type: async (text, context) => {
			await run(commands.type(text), context);
		},
		key: async (keys, repeat, context) => {
			await run(commands.key(keys, repeat), context);
		},
		holdKey: async (keys, seconds, context) => {
			await run(commands.holdKey(keys, seconds), context);
		},
	};
}

/** The command line for each action, exported for tests. Each runs without a shell, except the two captures. */
export function xdotoolCommands(options: { readonly typingDelayMs: number }) {
	const at = (point: Point | undefined) =>
		point === undefined ? [] : ["mousemove", String(point[0]), String(point[1])];
	const hold = (modifiers: readonly string[], inner: readonly string[]) => [
		...modifiers.flatMap((key) => ["keydown", key]),
		...inner,
		...[...modifiers].reverse().flatMap((key) => ["keyup", key]),
	];
	return {
		screenshot: () => ["sh", "-c", "import -window root png:- | base64 -w0"],
		zoom: ([x0, y0, x1, y1]: readonly [number, number, number, number]) => [
			"sh",
			"-c",
			// Crop at full resolution, then scale to fit the screen's size, keeping the aspect ratio.
			`import -window root -crop ${x1 - x0}x${y1 - y0}+${x0}+${y0} +repage -resize "$(xdotool getdisplaygeometry | tr ' ' x)" png:- | base64 -w0`,
		],
		click: (button: MouseButton, count: number, point: Point | undefined, modifiers: readonly string[]) => [
			"xdotool",
			...at(point),
			...hold(modifiers, ["click", "--repeat", String(count), "--delay", "80", BUTTONS[button]]),
		],
		drag: (from: Point, to: Point, modifiers: readonly string[]) => [
			"xdotool",
			...at(from),
			...hold(modifiers, ["mousedown", "1", "sleep", "0.1", ...at(to), "sleep", "0.1", "mouseup", "1"]),
		],
		move: (to: Point) => ["xdotool", ...at(to)],
		leftButton: (down: boolean) => ["xdotool", down ? "mousedown" : "mouseup", "1"],
		cursor: () => ["xdotool", "getmouselocation", "--shell"],
		scroll: (direction: ScrollDirection, amount: number, point: Point | undefined, modifiers: readonly string[]) => [
			"xdotool",
			...at(point),
			...hold(modifiers, ["click", "--repeat", String(amount), "--delay", "30", WHEEL[direction]]),
		],
		type: (text: string) => ["xdotool", "type", "--delay", String(options.typingDelayMs), "--", text],
		key: (keys: string, repeat: number) => [
			"xdotool",
			"key",
			"--repeat",
			String(repeat),
			"--delay",
			"50",
			"--",
			...keys.split(/\s+/),
		],
		holdKey: (keys: string, seconds: number) => {
			const combos = keys.split(/\s+/);
			return [
				"xdotool",
				...combos.flatMap((combo) => ["keydown", combo]),
				"sleep",
				String(seconds),
				...combos.flatMap((combo) => ["keyup", combo]),
			];
		},
	};
}

/** `xdotool getmouselocation --shell` prints `X=…` and `Y=…` lines. */
export function parseCursor(output: string): Point {
	const x = /^X=(\d+)$/m.exec(output)?.[1];
	const y = /^Y=(\d+)$/m.exec(output)?.[1];
	if (x === undefined || y === undefined) throw new Error(`unexpected xdotool output: ${output.trim()}`);
	return [Number(x), Number(y)];
}
