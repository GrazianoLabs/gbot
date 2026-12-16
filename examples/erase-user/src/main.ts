// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Erasing a customer's conversation. A care desk serves two customers, Ann and Bob, each in a conversation of their
// own; both tell it a card number. `DELETE /v1/users/ann/conversation` erases Ann's: the report counts what went, her
// card number is no longer anywhere in the SQLite file while Bob's still is, and her next message starts a
// conversation that knows nothing of the old one. Then `retention` erases Bob's once it has been idle long enough
// (a fraction of a second here; `idleDays: 30` in a real config). The first owner's conversation is never erased.
// The audit trail keeps two events for each erasure, with who asked and the counts, and none of what was erased.
//
// Offline the model is scripted: it says how many messages its conversation holds. With ANTHROPIC_API_KEY set the
// agent runs on Claude Haiku 5.5 (GBOT_MODEL overrides).
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import {
	type AuditEvent,
	type AuditVerdict,
	type ErasureReport,
	gbotModels,
	resolveConfig,
	startGbot,
} from "@gbot/server";

const live = Boolean(process.env.ANTHROPIC_API_KEY);

const agent = defineAgent({
	name: "desk",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions: "You are a care desk. Answer in one sentence, and say how many messages the customer has sent you.",
});

/** The offline model: it counts the messages of its conversation. */
function scripted(): Models {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const respond = (context: { messages: unknown[] }) => {
		const count = (context.messages as { role: string }[]).filter((message) => message.role === "user").length;
		return fauxAssistantMessage(`Noted. That is message ${count} of this conversation.`);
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

// In a real config the tokens come from the environment.
const tokens = { server: "server-token-0123456789", ann: "ann-0123456789abcdefgh", bob: "bob-0123456789abcdefgh" };
const cards = { ann: "4417-1234-5678-9113", bob: "5500-0000-0000-0004" };
const dir = await mkdtemp(join(tmpdir(), "gbot-erase-"));
const gbot = await startGbot(
	resolveConfig(
		{
			agent,
			storage: dir,
			http: { listen: "127.0.0.1:0", token: tokens.server },
			router: { batchMs: 0 },
			memory: false,
			helpers: false,
			users: {
				// The first owner's conversation is the agent's root and is never erased, so customers are other users.
				supervisor: { role: "owner" },
				ann: { role: "guest", token: tokens.ann },
				bob: { role: "guest", token: tokens.bob },
			},
			// A real config says `idleDays: 30`; this is a fifth of a second.
			retention: { idleDays: 200 / 86_400_000 },
		},
		dir,
	),
	{ models: live ? await gbotModels() : scripted() },
);

async function ask(user: "ann" | "bob", text: string): Promise<void> {
	const response = await fetch(`${gbot.api.url}/v1/messages?wait=true`, {
		method: "POST",
		headers: { authorization: `Bearer ${tokens[user]}`, "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	const body = (await response.json()) as { text?: string; reason?: string };
	console.log(`${user}: ${text.replace(cards[user], "<card>")}\n  -> ${body.text ?? body.reason}`);
}

/** Whose card numbers are in the agent's storage on disk: the database file and its write-ahead log. */
async function onDisk(): Promise<string> {
	const file = join(dir, "desk.sqlite");
	const bytes = [await readFile(file), ...(existsSync(`${file}-wal`) ? [await readFile(`${file}-wal`)] : [])];
	const text = Buffer.concat(bytes).toString("latin1");
	const found = (["ann", "bob"] as const).filter((user) => text.includes(cards[user]));
	return found.length === 0 ? "nobody's" : found.map((user) => `${user}'s`).join(" and ");
}

function show(report: ErasureReport): void {
	const { conversations, entries, tasks, submissions, records } = report.erased;
	console.log(
		`erased ${report.user}'s conversation (${report.reason}): ${conversations} conversation, ${submissions} inputs, ` +
			`${records} logged messages; entries and tasks gone: ${entries > 0 && tasks > 0}`,
	);
}

try {
	await ask("ann", `My card is ${cards.ann}.`);
	await ask("ann", "Did you get that?");
	await ask("bob", `Mine is ${cards.bob}.`);
	console.log(`card numbers in the database file: ${await onDisk()}`);

	const response = await fetch(`${gbot.api.url}/v1/users/ann/conversation`, {
		method: "DELETE",
		// The caller names the staff member it acts for; the audit trail keeps it.
		headers: { authorization: `Bearer ${tokens.server}`, "x-gbot-actor": "staff:maria" },
	});
	const report = (await response.json()) as ErasureReport;
	show(report);
	console.log(`not erased by gbot: ${report.kept.join("; ")}`);
	console.log(`card numbers in the database file: ${await onDisk()}`);
	await ask("ann", "Hello again.");

	const refused = await fetch(`${gbot.api.url}/v1/users/supervisor/conversation`, {
		method: "DELETE",
		headers: { authorization: `Bearer ${tokens.server}` },
	});
	console.log(`erasing the first owner: ${refused.status}`);

	// Bob has said nothing for longer than the retention period. Ann wrote a moment ago.
	await new Promise((resolve) => setTimeout(resolve, 250));
	await ask("ann", "Still there?");
	for (const each of (await gbot.erasure?.sweep()) ?? []) show(each);
	console.log(`card numbers in the database file: ${await onDisk()}`);

	// The audit trail outlives what it describes: who erased whose conversation, and how much, with no content.
	const audit = async <T>(path: string): Promise<T> =>
		(await (
			await fetch(`${gbot.api.url}${path}`, { headers: { authorization: `Bearer ${tokens.server}` } })
		).json()) as T;
	const trail = await audit<{ events: AuditEvent[] }>("/v1/audit");
	for (const event of trail.events) {
		const who = event.onBehalfOf === undefined ? event.actor : `${event.actor} for ${event.onBehalfOf}`;
		const erased = event.data.erased as { entries: number } | undefined;
		const what = erased === undefined ? "" : `, entries erased: ${erased.entries > 0}`;
		console.log(`audit ${event.seq}: ${event.type} of ${event.data.user} (${event.data.reason}) by ${who}${what}`);
	}
	const text = JSON.stringify(trail);
	const verdict = await audit<AuditVerdict>("/v1/audit/verify");
	console.log(
		`the audit trail: ${verdict.events} events, chain intact: ${verdict.ok}, ` +
			`card numbers in it: ${text.includes(cards.ann) || text.includes(cards.bob)}`,
	);
} finally {
	await gbot.close();
	await rm(dir, { recursive: true, force: true });
}
