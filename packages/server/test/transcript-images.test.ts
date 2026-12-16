// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { conversationTranscript, TRANSCRIPT_IMAGES } from "../src/index.ts";

const png = (n: number) => ({ type: "image", data: `png-${n}`, mimeType: "image/png" });
const shot = (n: number) => ({ role: "toolResult", toolName: "computer", content: [png(n)], isError: false });
const said = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const call = { role: "assistant", content: [{ type: "toolCall", name: "computer", arguments: {} }] };

/** A conversation with one entry per group of model messages, as `context()` returns it. */
function conversation(...entries: unknown[][]) {
	const records = entries.map((model, i) => ({ id: `e${i}`, model }));
	return { context: async () => ({ entries: records }) } as unknown as Parameters<typeof conversationTranscript>[0];
}

describe("transcript images", () => {
	const chat = conversation(
		[{ role: "user", content: "Check the status page" }],
		[said("Opening Chrome."), call, shot(1), call, shot(2), said("The screenshot shows Europe.")],
		[{ role: "user", content: "thanks" }, said("You're welcome.")],
	);

	it("leaves images out unless asked", async () => {
		expect((await conversationTranscript(chat)).map((item) => item.role)).toEqual([
			"user",
			"assistant",
			"assistant",
			"user",
			"assistant",
		]);
	});

	it("puts the last image before the answer that followed it, with how many there were", async () => {
		const items = await conversationTranscript(chat, { images: true });
		expect(items.map((item) => [item.role, item.text])).toEqual([
			["user", "Check the status page"],
			["assistant", "Opening Chrome."],
			["image", "computer"],
			["assistant", "The screenshot shows Europe."],
			["user", "thanks"],
			["assistant", "You're welcome."],
		]);
		expect(items[2]!.image).toEqual({ mimeType: "image/png", data: "png-2", count: 2 });
	});

	it("keeps only the newest images, and no image types a page could run", async () => {
		const turns = Array.from({ length: TRANSCRIPT_IMAGES + 5 }, (_, n) => [call, shot(n), said(`answer ${n}`)]);
		const items = await conversationTranscript(conversation(...turns), { images: true });
		const images = items.filter((item) => item.role === "image");
		expect(images).toHaveLength(TRANSCRIPT_IMAGES);
		expect(images[0]!.image!.data).toBe("png-5");
		const svg = {
			role: "toolResult",
			toolName: "x",
			content: [{ type: "image", data: "s", mimeType: "image/svg+xml" }],
		};
		expect(
			(await conversationTranscript(conversation([call, svg, said("done")]), { images: true })).map((i) => i.role),
		).toEqual(["assistant"]);
	});
});
