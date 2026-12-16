// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The NeMo Gym agent endpoint, offline. A stand-in Gym resources server rewards an answer that contains the task's
// `expected_answer`; gbot serves the agent with `gym` set, and two Gym input lines are posted to
// `/v1/agents/capitals/gym/run`, as NeMo Gym would. Each runs on a fresh copy of the agent in a simulated world, so the
// live agent's storage is untouched; the answer is the rollout with the verifier's reward. Live with
// ANTHROPIC_API_KEY on Claude Haiku 5.5; otherwise a scripted model that gets one capital wrong.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { anthropicModels, type GymRunResult, resolveConfig, startGbot } from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

/** Knows France and gets Australia wrong. */
function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const step = (context: Context) =>
		fauxAssistantMessage(text(context.messages.at(-1)?.content).includes("France") ? "Paris" : "Sydney");
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([step]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const models = createModels();
	models.setProvider(provider);
	return models;
}

// A stand-in for a Gym resources server's /verify; a real one runs in Python with NeMo Gym.
const verifier = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const task = JSON.parse(body) as {
			expected_answer: string;
			response: { output: { type: string; content?: { text: string }[] }[] };
		};
		const answer = task.response.output
			.flatMap((item) => (item.type === "message" ? (item.content ?? []).map((part) => part.text) : []))
			.join(" ");
		const reward = answer.toLowerCase().includes(task.expected_answer.toLowerCase()) ? 1 : 0;
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ reward }));
	});
});
await new Promise<void>((done) => verifier.listen(0, "127.0.0.1", done));
const verifyUrl = `http://127.0.0.1:${(verifier.address() as AddressInfo).port}`;

const storage = await mkdtemp(join(tmpdir(), "gbot-gym-endpoint-"));
const gbot = await startGbot(
	resolveConfig({
		agent,
		model: live ? { provider: "anthropic", modelId: "claude-haiku-5-5" } : { provider: "faux", modelId: "faux-1" },
		storage,
		http: { listen: "127.0.0.1:0" },
		gym: { verifyUrl },
	}),
	{ models: live ? anthropicModels() : scripted() },
);

try {
	const lines = [
		{ country: "France", expected_answer: "Paris" },
		{ country: "Australia", expected_answer: "Canberra" },
	].map(({ country, expected_answer }) => ({
		responses_create_params: {
			input: [{ role: "user", content: [{ type: "input_text", text: `What is the capital of ${country}?` }] }],
			tools: [{ type: "function", name: "web_search", parameters: { type: "object" } }],
		},
		expected_answer,
	}));
	for (const line of lines) {
		const response = await fetch(`${gbot.api.url}/v1/agents/capitals/gym/run`, {
			method: "POST",
			headers: { authorization: `Bearer ${gbot.api.token}`, "content-type": "application/json" },
			body: JSON.stringify(line),
		});
		const result = (await response.json()) as GymRunResult;
		const answer = (result.response?.output ?? [])
			.flatMap((item) => (item.type === "message" ? (item.content as { text: string }[]).map((p) => p.text) : []))
			.join(" ");
		console.log(
			`${line.expected_answer}: answer ${JSON.stringify(answer)}, reward ${result.reward}, ` +
				`tools ignored ${result.gbot.tools_ignored}, status ${result.gbot.status}`,
		);
	}
	// /verify passes through to the resources server, for a Gym client that verifies on its own.
	const passed = await fetch(`${gbot.api.url}/v1/gym/verify`, {
		method: "POST",
		headers: { authorization: `Bearer ${gbot.api.token}`, "content-type": "application/json" },
		body: JSON.stringify({ expected_answer: "Rome", response: { output: [] } }),
	});
	console.log(`verify passthrough: ${await passed.text()}`);
	const transcript = (await (
		await fetch(`${gbot.api.url}/v1/transcript`, { headers: { authorization: `Bearer ${gbot.api.token}` } })
	).json()) as { items: unknown[] };
	console.log(`the live agent's transcript has ${transcript.items.length} items`);
} finally {
	await gbot.close();
	verifier.close();
	await rm(storage, { recursive: true, force: true });
}
