// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Helpers: the agent delegates to sub-agents with its `helper` tool. Asked about two things, it starts two helpers in
// the background (one from the config's `researcher` profile, one `general`) and answers at once; each helper's answer
// comes back to the agent as a message, which it passes on with `send_to_user`. A quick question goes to a helper with
// `wait: true`. The program lists the helpers through the API and exports the rollouts, where each helper turn is its
// own record linked to the agent's turn that started it. Scripted offline; with ANTHROPIC_API_KEY, Claude decides.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { anthropicModels, exportAgentRollouts, resolveConfig, startGbot } from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const token = "example-api-token-0123456789";

// Offline, one faux provider plays the agent (faux-1) and its helpers (faux-helper).
const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }, { id: "faux-helper" }] });
const call = (args: Record<string, string | boolean>) =>
	fauxAssistantMessage(fauxToolCall("helper", args), { stopReason: "toolUse" });
const agentStep = (text: string, last: string): AssistantMessage => {
	if (text.startsWith("Two questions")) {
		return fauxAssistantMessage(
			[
				fauxToolCall("helper", {
					action: "start",
					name: "cities",
					profile: "researcher",
					task: "Which is the largest city in Italy?",
				}),
				fauxToolCall("helper", { action: "start", name: "rivers", task: "Which is the longest river in Italy?" }),
			],
			{ stopReason: "toolUse" },
		);
	}
	if (text.startsWith("Quick")) return call({ action: "start", name: "math", task: "What is 6 times 7?", wait: true });
	if (last === "toolResult" && text.startsWith("[helper math answered]")) return fauxAssistantMessage(text.slice(23));
	if (last === "toolResult" && text.startsWith("Started")) return fauxAssistantMessage("Two helpers are on it.");
	if (text.startsWith("[helper")) {
		return fauxAssistantMessage(fauxToolCall("send_to_user", { text: text.replace(/^\[[^\]]*\] /, "") }), {
			stopReason: "toolUse",
		});
	}
	return fauxAssistantMessage("");
};
const helperStep = (text: string): AssistantMessage =>
	fauxAssistantMessage(
		text.includes("city") ? "Rome." : text.includes("river") ? "The Po." : text.includes("6 times 7") ? "42." : "?",
	);
faux.setResponses(
	Array.from({ length: 40 }, () => (context, _options, _state, model) => {
		const messages = context.messages.filter((message) => message.role !== "system");
		const last = messages.at(-1) as { role: string; content: string | { type: string; text?: string }[] };
		const text = typeof last.content === "string" ? last.content : last.content.map((p) => p.text ?? "").join("");
		return model.id === "faux-helper" ? helperStep(text) : agentStep(text, last.role);
	}),
);
const fauxModels = createModels();
fauxModels.setProvider(faux.provider);

const haiku = { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" };
const storage = await mkdtemp(join(tmpdir(), "gbot-helpers-"));
const gbot = await startGbot(
	resolveConfig({
		storage,
		agent: defineAgent({
			name: "lead",
			model: live ? haiku : { provider: "faux", modelId: "faux-1" },
			instructions: "Delegate independent questions to helpers, and pass their answers on to the user.",
		}),
		http: { listen: "127.0.0.1:0", token },
		router: { batchMs: 0 },
		helpers: {
			profiles: {
				researcher: {
					description: "Finds facts and says where they come from.",
					instructions: "Answer the question in one sentence.",
					...(live ? {} : { model: { provider: "faux", modelId: "faux-helper" } }),
				},
				...(live ? {} : { general: { model: { provider: "faux", modelId: "faux-helper" } } }),
			},
		},
	}),
	{ models: live ? anthropicModels() : fauxModels },
);

const api = async (path: string, body?: unknown) => {
	const response = await fetch(`${gbot.api.url}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return (await response.json()) as Record<string, unknown>;
};

/** The answer's text, or why there is none (such as a model error). */
function answerOf(body: Record<string, unknown>): string {
	return typeof body.text === "string" ? body.text : `unanswered (${String(body.reason ?? JSON.stringify(body))})`;
}

let reports = 0;
gbot.helpers?.subscribe((event) => {
	if (event.type === "started") console.log(`  helper ${event.name} started (${event.profile})`);
	else {
		reports++;
		console.log(`  helper ${event.name} reports: ${event.text}`);
	}
});
const told: string[] = [];
gbot.router.subscribe((event) => {
	if (event.type === "message") told.push(event.text);
});

try {
	const first = await api("/v1/messages", {
		text: "Two questions: the largest city and the longest river in Italy.",
		wait: true,
	});
	console.log(`agent: ${answerOf(first)}`);
	// Claude takes longer than the script: wait up to two minutes live, ten seconds offline.
	for (
		let i = 0;
		typeof first.text === "string" && i < (live ? 12_000 : 1000) && (reports < 2 || told.length < 2);
		i++
	)
		await new Promise((r) => setTimeout(r, 10));
	for (const text of told.sort()) console.log(`agent to the user: ${text}`);

	const quick = await api("/v1/messages", { text: "Quick: what is 6 times 7?", wait: true });
	console.log(`agent: ${answerOf(quick)}`);

	const { helpers } = (await api("/v1/helpers")) as { helpers: { name: string; profile: string; status: string }[] };
	console.log(`helpers: ${helpers.map((h) => `${h.name} (${h.profile}, ${h.status})`).join(", ")}`);

	const exported = await exportAgentRollouts(gbot.host.harness, gbot.host.root, { agent: "lead" });
	for (const rollout of exported.rollouts.filter((r) => r.gbot.helper !== undefined)) {
		console.log(
			`rollout ${rollout.agent_ref.name}: started by the agent's turn ${rollout.gbot.helper?.parent_turn_index}`,
		);
	}
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
