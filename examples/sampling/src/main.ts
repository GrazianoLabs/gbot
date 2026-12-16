// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Sampling settings. A care desk is defined with `sampling: { temperature: 0, maxTokens: 400 }`: gbot sends the
// settings with every model request, they are part of the definition's revision, and each turn's rollout says which
// settings it ran with. `PUT /v1/definition` changes them while the agent runs, and the audit trail names who did.
// gbot refuses a setting the model would not get: Claude Sonnet 5.5 takes no temperature, so a definition that asks
// for one is an error, not a setting silently left out.
//
// Offline the model is scripted: it answers with the request options it was sent. With ANTHROPIC_API_KEY set the
// agent runs on Claude Haiku 5.5, which takes no temperature, with `thinkingLevel` and `maxTokens`.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent, type Sampling } from "@gbot/sdk";
import {
	type AuditEvent,
	checkSampling,
	type Definition,
	definitionRevision,
	gbotModels,
	type Rollout,
	resolveConfig,
	startGbot,
} from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const model = live ? { provider: "anthropic", modelId: "claude-haiku-5-5" } : { provider: "faux", modelId: "faux-1" };
const instructions = "You are the care desk. Answer in one sentence.";
const first: Sampling = live ? { thinkingLevel: "low", maxTokens: 400 } : { temperature: 0, maxTokens: 400 };
const second: Sampling = live ? { thinkingLevel: "medium", maxTokens: 800 } : { temperature: 0.7 };

const agent = defineAgent({ name: "desk", model, instructions, sampling: first });

/** The offline model: it answers with the request options it was sent. */
function scripted(): Models {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const respond = (_context: unknown, options: { temperature?: number; maxTokens?: number } | undefined) =>
		fauxAssistantMessage(`I was asked with temperature ${options?.temperature} and maxTokens ${options?.maxTokens}.`);
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([respond as never]);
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

const TOKEN = "server-token-0123456789";
const dir = await mkdtemp(join(tmpdir(), "gbot-sampling-"));
const gbot = await startGbot(
	resolveConfig(
		{ agent, storage: dir, http: { listen: "127.0.0.1:0", token: TOKEN }, router: { batchMs: 0 }, memory: false },
		dir,
	),
	{ models: live ? await gbotModels() : scripted() },
);

async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
	const response = await fetch(`${gbot.api.url}${path}`, {
		method,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-gbot-actor": "staff:maria" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return (await response.json()) as T;
}

async function ask(text: string): Promise<void> {
	const answer = await api<{ text?: string; definition?: { revision: string } }>("/v1/messages?wait=true", "POST", {
		text,
	});
	console.log(`owner: ${text}\n  -> ${answer.text}\n     ran on ${answer.definition?.revision}`);
}

const show = (what: string, definition: Definition) =>
	console.log(`${what}: revision ${definition.revision}, sampling ${JSON.stringify(definition.sampling ?? null)}`);

try {
	show("at start", await api<Definition>("/v1/definition"));
	console.log(`the same model and instructions without settings: revision ${definitionRevision(model, instructions)}`);
	await ask("What are your opening hours?");

	show("after PUT", await api<Definition>("/v1/definition", "PUT", { sampling: second }));
	await ask("And on Sundays?");

	// A setting that is not one is refused, and nothing changes.
	const refused = await api<{ error: string }>("/v1/definition", "PUT", { sampling: { temperature: 3 } });
	console.log(`a temperature of 3: ${refused.error}`);

	// So is a setting the model would not get. The catalog knows which Claude models take a temperature.
	const catalog = await gbotModels();
	for (const modelId of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
		try {
			checkSampling(catalog, { provider: "anthropic", modelId }, { temperature: 0 }, "desk");
		} catch (error) {
			console.log(`temperature 0 on ${modelId}: ${(error as Error).message}`);
		}
	}
	checkSampling(catalog, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { thinkingLevel: "low" }, "desk");
	console.log("thinkingLevel low on claude-sonnet-5-5: accepted");

	// Each turn's rollout says which settings it ran with.
	const lines = (
		await (await fetch(`${gbot.api.url}/v1/rollouts`, { headers: { authorization: `Bearer ${TOKEN}` } })).text()
	)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Rollout);
	for (const [turn, rollout] of lines.entries()) {
		console.log(
			`rollout ${turn + 1}: revision ${rollout.gbot.definition?.revision}, sampling ${JSON.stringify(rollout.gbot.sampling)}`,
		);
	}

	// And the audit trail says who set them.
	const trail = await api<{ events: AuditEvent[] }>("/v1/audit");
	for (const event of trail.events) {
		const who = event.onBehalfOf === undefined ? event.actor : `${event.actor} for ${event.onBehalfOf}`;
		const to = event.data.to as { sampling?: unknown };
		console.log(`audit ${event.seq}: ${event.type} by ${who}, sampling ${JSON.stringify(to.sampling ?? null)}`);
	}
} finally {
	await gbot.close();
	await rm(dir, { recursive: true, force: true });
}
