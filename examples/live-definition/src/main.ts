// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Changing an agent while it runs. A care desk starts on the instructions in its config. `PUT /v1/definition` gives
// it new instructions, with a label of the caller's own, and then another model, without a restart: the next message
// is answered on the new definition, and every answer names the revision it ran on. The change holds across a
// restart; `DELETE /v1/definition` goes back to the config's definition. The rollout export names each turn's
// revision too, and the audit trail holds who made each change and when: `x-gbot-actor` names the staff member the
// caller acts for, and `GET /v1/audit/verify` checks the trail's hash chain.
//
// Offline the two models are scripted: each says which model it is and repeats its instructions. With
// ANTHROPIC_API_KEY set the agent runs on Claude Haiku 5.5 and is moved to Claude Sonnet 5.5.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import {
	AUDIT_GENESIS,
	type AuditEvent,
	type AuditVerdict,
	type Definition,
	definitionRevision,
	type Gbot,
	gbotModels,
	resolveConfig,
	startGbot,
} from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const first = live
	? { provider: "anthropic", modelId: "claude-haiku-5-5" }
	: { provider: "faux", modelId: "faux-small" };
const second = live
	? { provider: "anthropic", modelId: "claude-sonnet-5-5" }
	: { provider: "faux", modelId: "faux-large" };
const OLD = "You are the care desk. Answer in one sentence.";
const NEW = "You are the care desk. Answer in one sentence, and only from the knowledge base.";

const agent = defineAgent({ name: "desk", model: first, instructions: OLD });

/** The offline models: each says which it is and which instructions it was given. */
function scripted(): Models {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-small" }, { id: "faux-large" }] });
	const respond = (context: { messages: unknown[] }, _options: unknown, _state: unknown, model: { id: string }) => {
		let instructions = "none";
		for (const message of context.messages as { sections?: Record<string, string | null> }[]) {
			const section = message.sections?.instructions;
			if (section !== undefined) instructions = section?.replace(/<\/?instructions>/g, "").trim() ?? "none";
		}
		return fauxAssistantMessage(`[${model.id}] my instructions: ${instructions}`);
	};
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
const dir = await mkdtemp(join(tmpdir(), "gbot-definition-"));
const models = live ? await gbotModels() : scripted();
const start = (): Promise<Gbot> =>
	startGbot(
		resolveConfig(
			{ agent, storage: dir, http: { listen: "127.0.0.1:0", token: TOKEN }, router: { batchMs: 0 }, memory: false },
			dir,
		),
		{ models },
	);
let gbot = await start();

// The caller (a helpdesk, say) names the staff member it acts for. The audit trail keeps it as `onBehalfOf`.
const STAFF = "staff:maria";

async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
	const response = await fetch(`${gbot.api.url}${path}`, {
		method,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-gbot-actor": STAFF },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return (await response.json()) as T;
}

async function ask(text: string): Promise<void> {
	const answer = await api<{ text?: string; definition?: { revision: string; label?: string } }>(
		"/v1/messages?wait=true",
		"POST",
		{ text },
	);
	const ran = answer.definition;
	const on = ran === undefined ? "?" : `${ran.revision}${ran.label === undefined ? "" : ` (${ran.label})`}`;
	console.log(`owner: ${text}\n  -> ${answer.text}\n     ran on ${on}`);
}

function show(what: string, definition: Definition): void {
	const label = definition.label === undefined ? "" : `, label ${definition.label}`;
	console.log(
		`${what}: revision ${definition.revision}${label}, model ${definition.model.modelId}, from the ${definition.source}`,
	);
}

try {
	show("at start", await api<Definition>("/v1/definition"));
	await ask("What are your opening hours?");

	// New instructions, named by the caller. The revision is known beforehand.
	console.log(`the new instructions will be revision ${definitionRevision(first, NEW)}`);
	show("after PUT", await api<Definition>("/v1/definition", "PUT", { instructions: NEW, label: "kb-only-1" }));
	await ask("And on Sundays?");

	// Another model, the same instructions.
	show("after PUT", await api<Definition>("/v1/definition", "PUT", { model: second, label: "kb-only-2" }));
	await ask("Can I pay by card?");

	// A model that does not exist is refused, and nothing changes.
	const refused = await api<{ error: string }>("/v1/definition", "PUT", {
		model: { provider: second.provider, modelId: "no-such-model" },
	});
	console.log(`a model that does not exist: ${refused.error}`);

	// The change holds across a restart.
	await gbot.close();
	gbot = await start();
	show("after a restart", await api<Definition>("/v1/definition"));

	const lines = (
		await (await fetch(`${gbot.api.url}/v1/rollouts`, { headers: { authorization: `Bearer ${TOKEN}` } })).text()
	)
		.trim()
		.split("\n");
	const revisions = lines.map(
		(line) => (JSON.parse(line) as { gbot: { definition?: { revision: string } } }).gbot.definition?.revision,
	);
	console.log(`revisions in the rollouts: ${revisions.join(", ")}`);

	show("after DELETE", await api<Definition>("/v1/definition", "DELETE"));
	await ask("Thanks.");

	// Who changed the definition: one event for each change, each carrying the hash of the one before it.
	const trail = await api<{ events: AuditEvent[]; head: { seq: number; hash: string } }>("/v1/audit");
	for (const event of trail.events) {
		const from = (event.data.from as { revision: string } | null)?.revision ?? "nothing";
		const to = event.data.to as { revision: string; label?: string };
		const label = to.label === undefined ? "" : ` (${to.label})`;
		console.log(
			`audit ${event.seq}: ${event.type} by ${event.actor} for ${event.onBehalfOf}, ${from} -> ${to.revision}${label}`,
		);
	}
	const chained = trail.events.every((event, at) => event.prev === (trail.events[at - 1]?.hash ?? AUDIT_GENESIS));
	const verdict = await api<AuditVerdict>("/v1/audit/verify");
	console.log(`the audit trail: ${verdict.events} events, each chained to the one before: ${chained && verdict.ok}`);
} finally {
	await gbot.close();
	await rm(dir, { recursive: true, force: true });
}
