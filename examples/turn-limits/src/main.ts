// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A cap on what one turn may do. The agent has a `drawer` tool that always says to look in the next drawer, so a
// model that trusts it would open drawers forever. `limits: { maxSteps: 3 }` lets a turn make three model requests:
// a question answered within them goes through, and the one that keeps opening drawers ends `unanswered` with the
// reason `step_limit`, before the third request's tool call runs. The conversation then takes the next message as usual.
//
// Offline the model is scripted: `open N drawers` makes it call the tool N times, and `find the key` forever. With
// ANTHROPIC_API_KEY set the agent runs on Claude Haiku 5.5 (GBOT_MODEL overrides) and decides for itself.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { gbotModels, LIMIT_ENTRY, resolveConfig, startGbot } from "@gbot/server";
import { Type } from "typebox";

const live = Boolean(process.env.ANTHROPIC_API_KEY);

let opened = 0;
const drawer = defineTool({
	name: "drawer",
	description: "Open the next drawer of the desk and say what is in it.",
	parameters: Type.Object({}),
	execute: async () => {
		opened++;
		return { output: [{ type: "text", text: `Drawer ${opened} is empty. The key may be in the next one.` }] };
	},
});

const agent = defineAgent({
	name: "desk",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions:
		"You look for things in a desk with the drawer tool. Keep opening drawers until you find what was asked.",
	tools: [drawer],
});

/** The offline model: one drawer a request, as many as the last message asks for. */
function scripted(): Models {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const text = (content: unknown) =>
		typeof content === "string"
			? content
			: (content as { text?: string }[]).map((block) => block.text ?? "").join("");
	const respond = (context: { messages: unknown[] }) => {
		const messages = (context.messages as { role: string; content: unknown }[]).filter((m) => m.role !== "system");
		const asked = messages.findLast((message) => message.role === "user");
		const done = messages.slice(messages.lastIndexOf(asked as never)).filter((m) => m.role === "toolResult").length;
		const wanted = /find the key/.test(text(asked?.content))
			? Number.POSITIVE_INFINITY
			: Number(/open (\d+) drawer/i.exec(text(asked?.content))?.[1] ?? 0);
		if (done < wanted) return fauxAssistantMessage(fauxToolCall("drawer", {}), { stopReason: "toolUse" });
		return fauxAssistantMessage(`I opened ${done} drawer(s) and found no key.`);
	};
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([respond]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Provider;
	const models = createModels();
	models.setProvider(provider);
	return models;
}

const dir = await mkdtemp(join(tmpdir(), "gbot-limits-"));
const gbot = await startGbot(
	resolveConfig(
		{
			agent,
			storage: dir,
			http: { listen: "127.0.0.1:0", token: "server-token-0123456789" },
			router: { batchMs: 0 },
			memory: false,
			helpers: false,
			// A turn may make three model requests, and call tools ten times in all.
			limits: { maxSteps: 3, maxToolCalls: 10 },
		},
		dir,
	),
	{ models: live ? await gbotModels() : scripted() },
);

async function ask(text: string): Promise<void> {
	const before = opened;
	const response = await fetch(`${gbot.api.url}/v1/messages?wait=true`, {
		method: "POST",
		headers: { authorization: "Bearer server-token-0123456789", "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	const body = (await response.json()) as { status: string; text?: string; reason?: string; detail?: string };
	const said = body.status === "done" ? body.text : `${body.reason}: ${body.detail}`;
	console.log(`owner: ${text}\n  -> ${body.status}: ${said}\n     drawers opened: ${opened - before}`);
}

try {
	await ask("Please open 2 drawers.");
	await ask("Please find the key.");
	const entries = await gbot.host.root.entries({ order: "descending" }, 50, undefined, BACKGROUND_CONTEXT);
	const limit = entries.items.find((entry) => entry.kind === LIMIT_ENTRY);
	console.log(`the transcript says why: ${JSON.stringify(limit?.data)}`);
	await ask("Never mind. Open 1 drawer.");
} finally {
	await gbot.close();
	await rm(dir, { recursive: true, force: true });
}
