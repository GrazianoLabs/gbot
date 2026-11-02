import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineExtension,
	defineTool,
	type Extension,
	GenerationTask,
	hook,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { ComputerMember } from "./toolset.ts";
import { xdotoolDesktop } from "./xdotool.ts";

/** A point on the screen, in screenshot pixels from the top left. */
export type Point = readonly [x: number, y: number];
export type MouseButton = "left" | "right" | "middle";
export type ScrollDirection = "up" | "down" | "left" | "right";

/**
 * The screen, mouse and keyboard that the computer use tools work. Coordinates are in the pixel space of the
 * screenshots it returns. Modifiers and keys use X keysym names, such as `ctrl`, `shift`, `Return` or `ctrl+s`.
 */
export interface Desktop {
	/** The whole screen, as a base64 PNG. */
	screenshot(context: Context): Promise<string>;
	/** The region `[x0, y0, x1, y1]` at full resolution, scaled to fit the screen's size, as a base64 PNG. */
	zoom(region: readonly [number, number, number, number], context: Context): Promise<string>;
	/** Click `count` times at `at`, or where the pointer is, holding `modifiers`. */
	click(
		button: MouseButton,
		count: number,
		at: Point | undefined,
		modifiers: readonly string[],
		context: Context,
	): Promise<void>;
	drag(from: Point, to: Point, modifiers: readonly string[], context: Context): Promise<void>;
	move(to: Point, context: Context): Promise<void>;
	/** Press (`true`) or release the left button where the pointer is. */
	leftButton(down: boolean, context: Context): Promise<void>;
	cursor(context: Context): Promise<Point>;
	scroll(
		direction: ScrollDirection,
		amount: number,
		at: Point | undefined,
		modifiers: readonly string[],
		context: Context,
	): Promise<void>;
	type(text: string, context: Context): Promise<void>;
	/** Press a key or a `+`-joined combination, `repeat` times. */
	key(keys: string, repeat: number, context: Context): Promise<void>;
	holdKey(keys: string, seconds: number, context: Context): Promise<void>;
}

export interface ComputerUseOptions {
	/** Extension name; default `gbot.computer-use`. Give each differently configured instance its own. */
	readonly name?: string;
	/**
	 * The desktop each call works. Default: `xdotoolDesktop(api.env)`, the screen of the agent's computer, which needs
	 * the desktop image (`firecrackerComputer({ image: "desktop" })`).
	 */
	readonly desktop?: (api: ToolExecutionApi, context: Context) => Desktop;
	/** Members to leave out, such as `["zoom"]`; the request then turns them off in the toolset's `configs`. */
	readonly omit?: readonly ComputerMember[];
}

/** The text the API expects for every action after a failed one in the same batch. */
export const NOT_EXECUTED = "Not executed: an earlier computer action in this turn failed.";

const Coordinate = Type.Tuple([Type.Integer({ minimum: 0 }), Type.Integer({ minimum: 0 })], {
	description: "[x, y] in screenshot pixels",
});
const Modifiers = Type.Optional(
	Type.String({ description: "Modifier keys to hold, such as shift, ctrl, alt or super, or ctrl+shift" }),
);
const Seconds = Type.Number({ minimum: 0, maximum: 300 });

/**
 * Claude's computer use tools as a pi-durable extension: the 17 members of `computer_toolset_20260801`, run in order
 * against a `Desktop`. Each call is a durable tool call like `bash`; `screenshot`, `zoom` and `cursor_position` are
 * safe to rerun after a crash, and the rest are not. When an action fails, the rest of the batch is answered with
 * `NOT_EXECUTED` instead of running, as the API requires.
 *
 * gbot sends these tools to Claude as the toolset (see `withComputerToolset()`), so the request has one toolset entry
 * instead of 17 tool definitions. The descriptions and schemas here are for other providers and for tests.
 */
export function computerUse(options: ComputerUseOptions = {}): Extension {
	const desktopFor = options.desktop ?? ((api: ToolExecutionApi) => xdotoolDesktop(api.env));
	// Conversations whose current batch has a failed action. The generation's afterTools hook ends the batch.
	const halted = new Set<ConversationId>();

	function member<P extends Parameters<typeof defineTool>[0]["parameters"]>(
		name: ComputerMember,
		description: string,
		parameters: P,
		run: (args: never, desktop: Desktop, context: Context) => Promise<ToolExecutionResult>,
		replay: "safe" | "unsafe" = "unsafe",
	): ToolRegistration {
		return defineTool({
			name,
			description,
			parameters,
			replay,
			executionMode: "sequential",
			execute: async (args, api, context) => {
				if (halted.has(api.conversationId)) return error(NOT_EXECUTED);
				try {
					return await run(args as never, desktopFor(api, context), context);
				} catch (cause) {
					halted.add(api.conversationId);
					return error(cause instanceof Error ? cause.message : String(cause));
				}
			},
		}) as ToolRegistration;
	}

	const click =
		(button: MouseButton, count: number) =>
		async ({ coordinate, text }: { coordinate?: Point; text?: string }, desktop: Desktop, context: Context) => {
			await desktop.click(button, count, coordinate, modifiers(text), context);
			return done();
		};
	const clickParameters = Type.Object({ coordinate: Type.Optional(Coordinate), text: Modifiers });

	const tools: ToolRegistration[] = [
		member(
			"screenshot",
			"Capture the whole screen.",
			Type.Object({}),
			async (_args, desktop, context) => image(await desktop.screenshot(context)),
			"safe",
		),
		member(
			"zoom",
			"Capture the region [x0, y0, x1, y1] at full resolution, to read small text.",
			Type.Object({ region: Type.Tuple([Type.Integer(), Type.Integer(), Type.Integer(), Type.Integer()]) }),
			async ({ region }: { region: [number, number, number, number] }, desktop, context) => {
				const [x0, y0, x1, y1] = region;
				if (x1 <= x0 || y1 <= y0) throw new Error(`zoom region ${JSON.stringify(region)} is empty`);
				return image(await desktop.zoom(region, context));
			},
			"safe",
		),
		member("left_click", "Click the left button.", clickParameters, click("left", 1)),
		member("right_click", "Click the right button.", clickParameters, click("right", 1)),
		member("middle_click", "Click the middle button.", clickParameters, click("middle", 1)),
		member("double_click", "Double-click the left button.", clickParameters, click("left", 2)),
		member("triple_click", "Triple-click the left button.", clickParameters, click("left", 3)),
		member(
			"left_click_drag",
			"Press the left button at start_coordinate, drag to coordinate, and release.",
			Type.Object({ start_coordinate: Coordinate, coordinate: Coordinate, text: Modifiers }),
			async (
				{ start_coordinate, coordinate, text }: { start_coordinate: Point; coordinate: Point; text?: string },
				desktop,
				context,
			) => {
				await desktop.drag(start_coordinate, coordinate, modifiers(text), context);
				return done();
			},
		),
		member(
			"mouse_move",
			"Move the pointer without clicking.",
			Type.Object({ coordinate: Coordinate }),
			async ({ coordinate }: { coordinate: Point }, desktop, context) => {
				await desktop.move(coordinate, context);
				return done();
			},
		),
		member("left_mouse_down", "Press the left button.", Type.Object({}), async (_args, desktop, context) => {
			await desktop.leftButton(true, context);
			return done();
		}),
		member("left_mouse_up", "Release the left button.", Type.Object({}), async (_args, desktop, context) => {
			await desktop.leftButton(false, context);
			return done();
		}),
		member(
			"cursor_position",
			"Report where the pointer is.",
			Type.Object({}),
			async (_args, desktop, context) => {
				const [x, y] = await desktop.cursor(context);
				return text(`X=${x}, Y=${y}`);
			},
			"safe",
		),
		member(
			"scroll",
			"Scroll with the mouse wheel.",
			Type.Object({
				scroll_direction: Type.Union([
					Type.Literal("up"),
					Type.Literal("down"),
					Type.Literal("left"),
					Type.Literal("right"),
				]),
				scroll_amount: Type.Integer({ minimum: 1, maximum: 100 }),
				coordinate: Type.Optional(Coordinate),
				text: Modifiers,
			}),
			async (
				args: { scroll_direction: ScrollDirection; scroll_amount: number; coordinate?: Point; text?: string },
				desktop,
				context,
			) => {
				await desktop.scroll(
					args.scroll_direction,
					args.scroll_amount,
					args.coordinate,
					modifiers(args.text),
					context,
				);
				return done();
			},
		),
		member(
			"type",
			"Type text at the keyboard focus.",
			Type.Object({ text: Type.String() }),
			async ({ text: typed }: { text: string }, desktop, context) => {
				await desktop.type(typed, context);
				return done();
			},
		),
		member(
			"key",
			"Press a key or combination, such as Return or ctrl+s.",
			Type.Object({ text: Type.String(), repeat: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
			async ({ text: keys, repeat }: { text: string; repeat?: number }, desktop, context) => {
				await desktop.key(keyNames(keys), repeat ?? 1, context);
				return done();
			},
		),
		member(
			"hold_key",
			"Hold a key or combination down for duration seconds.",
			Type.Object({ text: Type.String(), duration: Seconds }),
			async ({ text: keys, duration }: { text: string; duration: number }, desktop, context) => {
				await desktop.holdKey(keyNames(keys), duration, context);
				return done();
			},
		),
		member(
			"wait",
			"Wait duration seconds.",
			Type.Object({ duration: Seconds }),
			async ({ duration }: { duration: number }, _desktop, context) => {
				await sleep(duration * 1000, undefined, { signal: context.abortSignal });
				return done();
			},
		),
	];

	const omitted = new Set<string>(options.omit ?? []);
	return defineExtension({
		name: options.name ?? "gbot.computer-use",
		tools: tools.filter((tool) => !omitted.has(tool.name)),
		hooks: [
			hook(GenerationTask, {
				afterTools: (_assistant, _results, api) => {
					halted.delete(api.conversationId);
				},
			}),
		],
	});
}

/** `computerUse()` with its defaults: the screen of the agent's computer, through xdotool. */
export const ComputerUse: Extension = computerUse();

const KEY_ALIASES: Readonly<Record<string, string>> = {
	control: "ctrl",
	cmd: "super",
	command: "super",
	meta: "super",
	win: "super",
	windows: "super",
	option: "alt",
	enter: "Return",
	return: "Return",
	esc: "Escape",
	escape: "Escape",
	backspace: "BackSpace",
	delete: "Delete",
	del: "Delete",
	tab: "Tab",
	space: "space",
	pageup: "Page_Up",
	pagedown: "Page_Down",
	home: "Home",
	end: "End",
	up: "Up",
	down: "Down",
	left: "Left",
	right: "Right",
	arrowup: "Up",
	arrowdown: "Down",
	arrowleft: "Left",
	arrowright: "Right",
};

/** X keysym names for a key or `+`-joined combination, accepting the common spellings models use. */
export function keyNames(keys: string): string {
	return keys
		.trim()
		.split(/\s+/)
		.map((combo) =>
			combo
				.split("+")
				.map((key) => KEY_ALIASES[key.toLowerCase()] ?? key)
				.join("+"),
		)
		.join(" ");
}

function modifiers(text: string | undefined): readonly string[] {
	if (text === undefined || text.trim() === "") return [];
	return keyNames(text).split(/[+\s]+/);
}

function done(): ToolExecutionResult {
	return text("OK");
}

function text(value: string): ToolExecutionResult {
	return { output: [{ type: "text", text: value }] };
}

function image(data: string): ToolExecutionResult {
	return { output: [{ type: "image", data, mimeType: "image/png" }] };
}

function error(message: string): ToolExecutionResult {
	return { output: [{ type: "text", text: message }], isError: true };
}
