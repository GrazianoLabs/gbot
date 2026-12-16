// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { Models } from "@earendil-works/pi-ai/models";
import { describe, expect, it } from "vitest";
import {
	COMPUTER_MEMBERS,
	COMPUTER_TOOLSET,
	encodePng,
	keyNames,
	parseCursor,
	toClientToolsetRequest,
	withClientToolsets,
	xdotoolCommands,
} from "../src/index.ts";

const tool = (name: string, extra: object = {}) => ({
	name,
	description: name,
	eager_input_streaming: true,
	input_schema: { type: "object", properties: {}, required: [] },
	...extra,
});

describe("toClientToolsetRequest", () => {
	it("leaves a request without computer tools alone", () => {
		expect(toClientToolsetRequest({ model: "m", tools: [tool("bash")], messages: [] })).toBeUndefined();
		expect(toClientToolsetRequest({ model: "m", messages: [] })).toBeUndefined();
	});

	it("moves members added mid-conversation into the toolset entry", () => {
		const placeholder = tool("__pi_deferred_placeholder__", { defer_loading: true });
		const addition = (name: string, extra: object = {}) => ({
			type: "tool_addition",
			tool: { type: "tool_definition", definition: tool(name) },
			...extra,
		});
		const payload = {
			model: "claude-opus-5-5",
			tools: [tool("bash"), placeholder],
			messages: [
				{ role: "user", content: [{ type: "text", text: "Hello." }] },
				{ role: "assistant", content: [{ type: "text", text: "Hi." }] },
				{
					role: "system",
					content: [
						...COMPUTER_MEMBERS.map((name) => addition(name)),
						addition("memory_search", { cache_control: { type: "ephemeral" } }),
					],
				},
				{ role: "system", content: [addition("zoom", { cache_control: { type: "ephemeral" } })] },
				{ role: "user", content: [{ type: "text", text: "Take a screenshot." }] },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "c1", name: "screenshot", input: {} }],
				},
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] },
			],
		};
		const request = toClientToolsetRequest(payload);
		expect(request?.tools).toEqual([tool("bash"), placeholder, { type: COMPUTER_TOOLSET }]);
		const messages = request?.messages as { role: string; content: Record<string, unknown>[] }[];
		expect(messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"system",
			"user",
			"assistant",
			"user",
		]);
		expect(messages[2]?.content).toEqual([addition("memory_search", { cache_control: { type: "ephemeral" } })]);
		expect(messages[4]?.content[0]).toMatchObject({ name: "screenshot", toolset_name: "computer" });
		expect(messages[5]?.content[0]).toMatchObject({ toolset_name: "computer" });
		expect(payload.messages).toHaveLength(7);
	});

	it("turns off members removed mid-conversation", () => {
		const removal = (name: string) => ({ type: "tool_removal", tool: { type: "tool_reference", name } });
		const payload = {
			model: "claude-opus-5-5",
			tools: [tool("bash"), ...COMPUTER_MEMBERS.map((name) => tool(name))],
			messages: [
				{ role: "user", content: [{ type: "text", text: "Hello." }] },
				{ role: "system", content: [{ type: "text", text: "Zoom is gone." }, removal("zoom")] },
			],
		};
		const request = toClientToolsetRequest(payload);
		expect(request?.tools).toEqual([tool("bash"), { type: COMPUTER_TOOLSET, configs: { zoom: { enabled: false } } }]);
		const messages = request?.messages as { content: unknown[] }[];
		expect(messages[1]?.content).toEqual([{ type: "text", text: "Zoom is gone." }]);

		const all = toClientToolsetRequest({
			...payload,
			messages: [payload.messages[0], { role: "system", content: COMPUTER_MEMBERS.map(removal) }],
		});
		expect(all?.tools).toEqual([tool("bash")]);
		expect(all?.messages).toEqual([payload.messages[0]]);
	});

	it("sends the members as one toolset entry and tags their calls and results", () => {
		const members = COMPUTER_MEMBERS.filter((name) => name !== "zoom");
		const payload = {
			model: "claude-opus-5-5",
			betas: ["fine-grained-tool-streaming-2025-05-14", "interleaved-thinking-2025-05-14"],
			tools: [
				tool("bash"),
				...members.map((name, index) =>
					tool(name, index === members.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
				),
			],
			messages: [
				{ role: "user", content: [{ type: "text", text: "Open the page." }] },
				{
					role: "assistant",
					content: [
						{ type: "tool_use", id: "t1", name: "left_click", input: { coordinate: [10, 20] } },
						{ type: "tool_use", id: "t2", name: "bash", input: { command: "ls" } },
						{ type: "tool_use", id: "t3", name: "screenshot", input: {} },
					],
				},
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "OK" }] },
						{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "a.txt" }] },
						{ type: "tool_result", tool_use_id: "t3", content: [{ type: "image", source: {} }] },
					],
				},
			],
		};
		const before = JSON.stringify(payload);
		const request = toClientToolsetRequest(payload);
		expect(JSON.stringify(payload)).toBe(before);

		expect(request?.tools).toEqual([
			tool("bash"),
			{ type: COMPUTER_TOOLSET, configs: { zoom: { enabled: false } }, cache_control: { type: "ephemeral" } },
		]);
		expect(request?.betas).toEqual(["interleaved-thinking-2025-05-14"]);
		const [, assistant, results] = (request?.messages ?? []) as { content: Record<string, unknown>[] }[];
		expect(assistant?.content.map((block) => block.toolset_name)).toEqual(["computer", undefined, "computer"]);
		expect(results?.content.map((block) => block.toolset_name)).toEqual(["computer", undefined, "computer"]);
	});

	it("drops the betas field when the only beta is the one the toolset rejects", () => {
		const request = toClientToolsetRequest({
			betas: ["fine-grained-tool-streaming-2025-05-14"],
			tools: COMPUTER_MEMBERS.map((name) => tool(name)),
			messages: [],
		});
		expect(request).not.toHaveProperty("betas");
		expect(request?.tools).toEqual([{ type: COMPUTER_TOOLSET }]);
	});
});

describe("withClientToolsets", () => {
	function recordingModels() {
		const calls: { method: string; options: { onPayload?: (p: unknown, m: unknown) => unknown } | undefined }[] = [];
		const models = {
			streamSimple: (_model: unknown, _context: unknown, options?: never) => {
				calls.push({ method: "streamSimple", options });
				return "stream";
			},
			getModel: () => "a model",
		} as unknown as Models;
		return { calls, models };
	}
	const payload = { tools: [tool("screenshot")], messages: [] };

	it("rewrites Anthropic requests after the caller's own onPayload", async () => {
		const { calls, models } = recordingModels();
		const bridged = withClientToolsets(models);
		expect(withClientToolsets(bridged)).toBe(bridged);
		expect(bridged.getModel("anthropic", "x")).toBe("a model");

		const seen: unknown[] = [];
		const result = bridged.streamSimple({ api: "anthropic-messages" } as never, { messages: [] }, {
			onPayload: (p: unknown) => {
				seen.push(p);
				return undefined;
			},
		} as never);
		expect(result).toBe("stream");
		const rewritten = (await calls[0]?.options?.onPayload?.(payload, {})) as { tools: unknown[] };
		expect(seen).toEqual([payload]);
		expect(rewritten.tools).toEqual([{ type: COMPUTER_TOOLSET, configs: expect.any(Object) }]);
		expect(await calls[0]?.options?.onPayload?.({ tools: [tool("bash")], messages: [] }, {})).toBeUndefined();
	});

	it("passes other providers' requests through untouched", () => {
		const { calls, models } = recordingModels();
		withClientToolsets(models).streamSimple({ api: "openai-responses" } as never, { messages: [] });
		expect(calls[0]?.options).toBeUndefined();
	});
});

describe("xdotool commands", () => {
	const commands = xdotoolCommands({ typingDelayMs: 12 });

	it("clicks, holding modifiers around the click", () => {
		expect(commands.click("left", 2, [10, 20], ["ctrl", "shift"])).toEqual([
			"xdotool",
			"mousemove",
			"10",
			"20",
			"keydown",
			"ctrl",
			"keydown",
			"shift",
			"click",
			"--repeat",
			"2",
			"--delay",
			"80",
			"1",
			"keyup",
			"shift",
			"keyup",
			"ctrl",
		]);
		expect(commands.click("right", 1, undefined, [])).toEqual([
			"xdotool",
			"click",
			"--repeat",
			"1",
			"--delay",
			"80",
			"3",
		]);
	});

	it("scrolls, types, presses keys and drags", () => {
		expect(commands.scroll("down", 3, [5, 6], [])).toEqual([
			"xdotool",
			"mousemove",
			"5",
			"6",
			"click",
			"--repeat",
			"3",
			"--delay",
			"30",
			"5",
		]);
		expect(commands.type("-rf hello")).toEqual(["xdotool", "type", "--delay", "12", "--", "-rf hello"]);
		expect(commands.key("ctrl+s", 2)).toEqual(["xdotool", "key", "--repeat", "2", "--delay", "50", "--", "ctrl+s"]);
		expect(commands.drag([1, 2], [3, 4], [])).toEqual([
			"xdotool",
			"mousemove",
			"1",
			"2",
			"mousedown",
			"1",
			"sleep",
			"0.1",
			"mousemove",
			"3",
			"4",
			"sleep",
			"0.1",
			"mouseup",
			"1",
		]);
		expect(commands.zoom([100, 200, 400, 350]).at(-1)).toContain("-crop 300x150+100+200 +repage -resize");
	});

	it("reads the pointer position", () => {
		expect(parseCursor("X=512\nY=384\nSCREEN=0\nWINDOW=123\n")).toEqual([512, 384]);
		expect(() => parseCursor("nope")).toThrow("unexpected xdotool output");
	});

	it("accepts the key names models use", () => {
		expect(keyNames("cmd+Enter")).toBe("super+Return");
		expect(keyNames("ctrl+shift+t")).toBe("ctrl+shift+t");
		expect(keyNames("esc")).toBe("Escape");
		expect(keyNames("Page_Down")).toBe("Page_Down");
	});
});

describe("encodePng", () => {
	it("writes a PNG with the right size", () => {
		const png = encodePng(3, 2, () => [255, 0, 0]);
		expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		expect(png.readUInt32BE(16)).toBe(3);
		expect(png.readUInt32BE(20)).toBe(2);
	});
});
