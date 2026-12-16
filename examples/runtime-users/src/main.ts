// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Users at run time. A help desk in front of the agent makes a user for each customer as they arrive:
// `PUT /v1/users/<name>` gives the customer a conversation of their own, a role and a daily budget, kept in the
// agent's storage. The desk holds the server's token and writes as each customer (`"user": "<name>"`), so customers
// need no token. The users are there again after a restart, `DELETE /v1/users/<name>` removes a customer and erases
// their conversation, and the audit trail says who made and removed whom.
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
	type ErasureReport,
	type Gbot,
	gbotModels,
	resolveConfig,
	startGbot,
	type UserInfo,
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

// In a real config the token comes from the environment.
const TOKEN = "server-token-0123456789";
const CARD = "4417-1234-5678-9113";
const dir = await mkdtemp(join(tmpdir(), "gbot-runtime-users-"));
const models = live ? await gbotModels() : scripted();
const start = (): Promise<Gbot> =>
	startGbot(
		resolveConfig(
			{
				agent,
				storage: dir,
				http: { listen: "127.0.0.1:0", token: TOKEN },
				router: { batchMs: 0 },
				memory: false,
				helpers: false,
				// The config lists the owner. Customers are made while the server runs.
				users: { supervisor: { role: "owner" } },
			},
			dir,
		),
		{ models },
	);
let gbot = await start();

/** A request with the server's token, as the help desk makes them for the staff member it acts for. */
async function api<T>(path: string, method = "GET", body?: unknown): Promise<{ status: number; body: T }> {
	const response = await fetch(`${gbot.api.url}${path}`, {
		method,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-gbot-actor": "staff:maria" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return { status: response.status, body: (await response.json()) as T };
}

async function ask(user: string, text: string): Promise<void> {
	const answer = await api<{ text?: string; error?: string }>("/v1/messages?wait=true", "POST", { text, user });
	const said = answer.body.text ?? `${answer.status} ${answer.body.error}`;
	console.log(`${user}: ${text.replace(CARD, "<card>")}\n  -> ${said}`);
}

/** Whether the card number is in the agent's storage on disk: the database file and its write-ahead log. */
async function onDisk(): Promise<boolean> {
	const file = join(dir, "desk.sqlite");
	const bytes = [await readFile(file), ...(existsSync(`${file}-wal`) ? [await readFile(`${file}-wal`)] : [])];
	return Buffer.concat(bytes).includes(CARD);
}

async function names(): Promise<string> {
	const { users } = (await api<{ users: UserInfo[] }>("/v1/users")).body;
	return users.map((user) => `${user.name} (${user.role}, ${user.source})`).join(", ");
}

try {
	// A customer arrives: a guest with a conversation of their own and two dollars a day.
	const made = await api<UserInfo>("/v1/users/cust-17", "PUT", { budget: { dailyUsd: 2 } });
	console.log(`PUT cust-17: ${made.status}, ${made.body.role}, budget $${made.body.budget?.dailyUsd} a day`);
	await api("/v1/users/cust-18", "PUT");
	await ask("cust-17", `My card is ${CARD}.`);
	await ask("cust-17", "Did you get that?");
	await ask("cust-18", "Hello.");
	console.log(`users: ${await names()}`);

	// The same request again changes a user: a member may use the agent's tools.
	const changed = await api<UserInfo>("/v1/users/cust-18", "PUT", { role: "member" });
	console.log(`PUT cust-18 again: ${changed.status}, ${changed.body.role}`);
	const refused = await api<{ error: string }>("/v1/users/supervisor", "PUT", { role: "guest" });
	console.log(`PUT supervisor: ${refused.status}, ${refused.body.error}`);

	// The users and their conversations are in the agent's storage.
	await gbot.close();
	gbot = await start();
	console.log(`after a restart: ${await names()}`);
	await ask("cust-17", "Still there?");

	// The customer leaves: the user goes, and their conversation is erased.
	console.log(`the card number is in the database file: ${await onDisk()}`);
	const removed = await api<ErasureReport>("/v1/users/cust-17", "DELETE");
	console.log(
		`DELETE cust-17: ${removed.status}, erased ${removed.body.erased.conversations} conversation ` +
			`(${removed.body.reason}), entries gone: ${removed.body.erased.entries > 0}`,
	);
	console.log(`the card number is in the database file: ${await onDisk()}`);
	await ask("cust-17", "Hello again.");
	console.log(`users: ${await names()}`);

	// Who made, changed and removed whom.
	const trail = await api<{ events: AuditEvent[] }>("/v1/audit");
	for (const event of trail.body.events) {
		console.log(`audit ${event.seq}: ${event.type} of ${event.data.user} by ${event.actor} for ${event.onBehalfOf}`);
	}
} finally {
	await gbot.close();
	await rm(dir, { recursive: true, force: true });
}
