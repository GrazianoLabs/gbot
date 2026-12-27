// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The dashboard's chat shows what the agent saw: an agent with a `screenshot` tool looks at a status board (a picture
// this program draws: four services, one of them red) and answers in markdown. The program reads the transcript as the
// dashboard does, with `GET /v1/transcript?images=1`, where the last screenshot before the answer comes as an `image`
// item. With --stay the server keeps running: open the printed address to see the screenshot and the rendered answer.
//
// With ANTHROPIC_API_KEY set, Claude (Haiku 5.5 unless GBOT_MODEL names another) looks at the picture; otherwise a faux
// model scripted to call the tool and answer.
//
// The server runs as a product, "Status Desk" 1.2.0 (config `product`): the dashboard's header and title show that
// name and version instead of gbot's, and `GET /v1/health` returns it. With one agent the header has no agent menu.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { resolveConfig, startGbot } from "@gbot/server";
import { Type } from "typebox";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const stay = process.argv.includes("--stay");
const token = process.env.GBOT_TOKEN ?? "dashboard-example-token-0123";

/** A 640x400 PNG: four tiles in a row, green except the third, which is red. */
function statusBoard(): string {
	const width = 640;
	const height = 400;
	const rows: Buffer[] = [];
	for (let y = 0; y < height; y++) {
		const row = Buffer.alloc(1 + width * 3);
		for (let x = 0; x < width; x++) {
			const tile = Math.floor(x / 160);
			const inside = x % 160 >= 16 && x % 160 < 144 && y >= 120 && y < 280;
			const color = !inside ? [245, 246, 248] : tile === 2 ? [204, 40, 40] : [40, 160, 80];
			row.set(color, 1 + x * 3);
		}
		rows.push(row);
	}
	const chunk = (type: string, data: Buffer) => {
		const head = Buffer.alloc(8);
		head.writeUInt32BE(data.length);
		head.write(type, 4, "ascii");
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
		return Buffer.concat([head, data, crc]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
	const png = Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(Buffer.concat(rows))),
		chunk("IEND", Buffer.alloc(0)),
	]);
	return png.toString("base64");
}

const screenshot = defineTool({
	name: "screenshot",
	description:
		"A screenshot of the status board: one tile per service, left to right auth, api, billing, search. Green is up, red is down.",
	parameters: Type.Object({}),
	execute: async () => ({ output: [{ type: "image", data: statusBoard(), mimeType: "image/png" }] }),
});

const agent = defineAgent({
	name: "status-watcher",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You watch the status board. Take a screenshot, then answer in markdown: a one-line summary, then a bullet list " +
		"with each service name in bold and its state. Describe what you saw; do not refer to the screenshot itself.",
	tools: [screenshot],
});

const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
} else {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("screenshot", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage(
			"One service is down.\n- **auth:** up\n- **api:** up\n- **billing:** down\n- **search:** up",
		),
	]);
	models.setProvider(faux.provider);
}

const storage = await mkdtemp(join(tmpdir(), "gbot-dashboard-example-"));
const gbot = await startGbot(
	resolveConfig({
		agent,
		model: live
			? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
			: { provider: "faux", modelId: "faux-1" },
		storage,
		http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:0", token },
		product: { name: "Status Desk", version: "1.2.0" },
		router: { batchMs: 0 },
		memory: false,
		helpers: false,
	}),
	{ models },
);
console.log(`model: ${live ? (process.env.GBOT_MODEL ?? "claude-haiku-5-5") : "faux, scripted"}`);

const call = async (path: string, body?: unknown) =>
	await (
		await fetch(`${gbot.api.url}${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		})
	).json();
const health = (await (await fetch(`${gbot.api.url}/v1/health`)).json()) as {
	product?: { name: string; version?: string };
	version: string;
};
console.log(`product: ${health.product?.name} ${health.product?.version} (on gbot ${health.version})`);
const answer = (await call("/v1/messages", { text: "How is the status board?", wait: true })) as { text: string };
console.log(`answer:\n${answer.text}`);

const get = async (path: string) =>
	(await call(path)) as {
		items: { role: string; text: string; image?: { mimeType: string; data: string; count: number } }[];
	};
const plain = await get("/v1/transcript");
console.log(`transcript: ${plain.items.map((item) => item.role).join(", ")}`);
const withImages = await get("/v1/transcript?images=1");
console.log(`with images: ${withImages.items.map((item) => item.role).join(", ")}`);
const image = withImages.items.find((item) => item.role === "image");
if (image?.image) {
	const bytes = Buffer.from(image.image.data, "base64");
	console.log(
		`image: ${image.image.mimeType} from ${image.text}, ${bytes.length} bytes, png: ${bytes.subarray(1, 4).toString()}`,
	);
}

if (stay) {
	console.log(`\nThe server keeps running. Open ${gbot.api.url}/dashboard#token=${token}\nCtrl-C here stops it.`);
	await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
}
await gbot.close();
await rm(storage, { recursive: true, force: true });
