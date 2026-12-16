// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Attach to a running agent: a gbot server runs the on-call agent (src/agent.ts), and a client follows its
// conversation live through the same API `gbot attach` uses. It sees the tool call while it runs (with its progress
// output), the result, and the answer; then it starts a second check and interrupts it.
//
// With ANTHROPIC_API_KEY set, Claude (Haiku 5.5 unless GBOT_MODEL names another) does the work; otherwise a faux model
// scripted to call the same tool. With --stay the server keeps running and the program prints the `gbot attach` command
// to watch it from another terminal.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AttachClient, type AttachEvent, resolveConfig, startGbot } from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const stay = process.argv.includes("--stay");
const token = process.env.GBOT_TOKEN ?? "attach-example-token-0123";
const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
} else {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	// A message naming a service checks it; a tool result is summarized.
	faux.setResponses(
		Array.from({ length: 20 }, () => (context: { messages: readonly { role: string; content: unknown }[] }) => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult") {
				const text = JSON.stringify(last.content);
				return fauxAssistantMessage(
					text.includes("degraded") ? "Billing is degraded: 3% of payments time out." : "All good.",
				);
			}
			const asked = JSON.stringify(last?.content ?? "");
			const name = ["billing", "search", "api"].find((service) => asked.includes(service)) ?? "api";
			return fauxAssistantMessage(fauxToolCall("check_service", { name }), { stopReason: "toolUse" });
		}),
	);
	models.setProvider(faux.provider);
}

const storage = await mkdtemp(join(tmpdir(), "gbot-attach-example-"));
const gbot = await startGbot(
	resolveConfig({
		agent,
		model: live
			? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
			: { provider: "faux", modelId: "faux-1" },
		storage,
		http: { listen: "127.0.0.1:0", token },
		router: { batchMs: 0 },
		memory: false,
		helpers: false,
	}),
	{ models },
);
console.log(`model: ${live ? (process.env.GBOT_MODEL ?? "claude-haiku-5-5") : "faux, scripted"}`);

const client = new AttachClient({ url: gbot.api.url, token });
const events: AttachEvent[] = [];
let running = "";
client.on((event) => {
	events.push(event);
	if (event.type === "live") {
		const now = event.tools.filter((tool) => tool.status === "running").map((tool) => tool.name);
		if (now.join() !== running && now.length > 0) console.log(`live: running ${now.join(", ")}`);
		running = now.join();
		for (const tool of event.tools) if (tool.output) progress.add(tool.output.split("\n").at(-1) ?? "");
	}
	if (event.type === "activity") {
		for (const item of event.items) {
			if (item.kind === "tool_call") console.log(`tool call: ${item.name} ${item.args}`);
			if (item.kind === "tool_result") console.log(`tool result: ${item.text}`);
			if (item.kind === "assistant") console.log(`agent: ${item.text}`);
		}
	}
});
const progress = new Set<string>();
console.log(`attached to ${await client.connect()}`);

const answered = (id: string) =>
	new Promise<Extract<AttachEvent, { type: "answer" }>>((resolve) => {
		const stop = client.on((event) => {
			if (event.type === "answer" && event.ids.includes(id)) {
				stop();
				resolve(event);
			}
		});
	});

// 1. A turn, followed live.
const first = client.send("Is billing healthy?");
await answered(first);
console.log(`progress seen while it ran: ${progress.size > 0}`);

// 2. A second check, interrupted while its tool runs.
const second = client.send("Now check search, please.");
const ended = answered(second);
await new Promise<void>((resolve) => {
	const stop = client.on((event) => {
		if (event.type === "live" && event.tools.some((tool) => tool.status === "running")) {
			stop();
			resolve();
		}
	});
});
client.interrupt();
console.log(`interrupted: ${(await ended).status}`);
const transcript = await client.transcript();
console.log(`stored transcript: ${transcript.length} lines`);

if (stay) {
	console.log(
		`\nThe server keeps running. In another terminal:\n\n  GBOT_TOKEN=${token} node ../../packages/server/src/cli.ts attach --url ${gbot.api.url}\n\nCtrl-C here stops it.`,
	);
	client.close();
	await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
} else {
	client.close();
}
await gbot.close();
await rm(storage, { recursive: true, force: true });
