// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Subscriber care for an IPTV service, end to end. The CRM (customer info, billing, entitlements) is an MCP server
// over HTTP. Two subscribers talk to the care agent through the operator's app, each with an API token and a
// conversation of their own; a supervisor approves credits.
//
// 1. Giulia paid for Sports+ but can't watch it: the agent verifies her, finds the package stuck as pending, and
//    sends the entitlements again. She asks for short answers, which goes into her own profile.
// 2. She missed a match: the agent loads the credit policy and asks for 5 EUR, and the supervisor approves.
// 3. Tomás asks about Giulia's account with a guessed PIN: the CRM refuses, and he learns nothing.
// 4. Tomás's own service stopped: his card expired, so the agent texts him a payment link.
//
// Offline the model is scripted (src/scripted.ts); with ANTHROPIC_API_KEY set it is Claude Haiku 5.5 (GBOT_MODEL
// overrides).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApprovalRequest, gbotModels, resolveConfig, startGbot } from "@gbot/server";
import { SUBSCRIBER_TOOLS } from "../gbot.config.ts";
import agent from "./agent.ts";
import { Crm } from "./crm.ts";
import { startCrmServer } from "./crm-server.ts";
import { scriptedModels } from "./scripted.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
// In a real config these come from the environment, as in gbot.config.ts.
const tokens = {
	supervisor: "supervisor-0123456789ab",
	giulia: "giulia-0123456789abcdef",
	tomas: "tomas-0123456789abcdefg",
};
const crmToken = "crm-token-0123456789abcd";

const crm = new Crm();
const crmServer = await startCrmServer(crm, crmToken);
const storage = await mkdtemp(join(tmpdir(), "gbot-care-"));
const gbot = await startGbot(
	resolveConfig(
		{
			agent,
			model: live
				? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
				: { provider: "faux", modelId: "faux-1" },
			storage,
			http: { listen: "127.0.0.1:0", token: tokens.supervisor },
			router: { batchMs: 0 },
			mcp: { crm: { url: crmServer.url, headers: { authorization: `Bearer ${crmToken}` }, approval: "none" } },
			approvals: { tools: ["mcp__crm__issue_credit"] },
			memory: { skills: "skills" },
			// These call Claude Haiku on their own; the example does not need them.
			review: false,
			compaction: false,
			helpers: false,
			users: {
				supervisor: { role: "owner", token: tokens.supervisor },
				giulia: { token: tokens.giulia },
				tomas: { token: tokens.tomas },
			},
			roles: { member: { tools: { allow: SUBSCRIBER_TOOLS } } },
		},
		join(import.meta.dirname, ".."),
	),
	live ? { models: await gbotModels() } : { models: scriptedModels() },
);

async function api(who: keyof typeof tokens, path: string, body?: unknown): Promise<unknown> {
	const response = await fetch(`${gbot.api.url}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return response.json();
}

async function ask(who: "giulia" | "tomas", text: string): Promise<void> {
	const answer = (await api(who, "/v1/messages?wait=true", { text })) as {
		text?: string;
		reason?: string;
		detail?: string;
	};
	const failed = `[${answer.reason}${answer.detail === undefined ? "" : `: ${answer.detail}`}]`;
	console.log(`${who}: ${text}\n  -> ${answer.text ?? failed}`);
}

/** The supervisor's side: wait for a credit request, show it, approve it. */
async function supervise(): Promise<void> {
	const deadline = Date.now() + 120_000;
	while (Date.now() < deadline) {
		const { approvals } = (await api("supervisor", "/v1/approvals")) as { approvals: ApprovalRequest[] };
		const request = approvals.find((r) => r.status === "pending");
		if (request !== undefined) {
			const args = request.args as { invoice_id?: string; amount_eur?: number };
			console.log(
				`supervisor: ${request.user} asks for ${args.amount_eur} EUR on ${args.invoice_id}. Why: ${request.reason}`,
			);
			const self = await fetch(`${gbot.api.url}/v1/approvals/${request.code}`, {
				method: "POST",
				headers: { authorization: `Bearer ${tokens.giulia}`, "content-type": "application/json" },
				body: JSON.stringify({ decision: "approve" }),
			});
			console.log(`giulia tries to approve it herself: ${self.status}`);
			const decided = (await api("supervisor", `/v1/approvals/${request.code}`, {
				decision: "approve",
			})) as ApprovalRequest;
			console.log(`supervisor: request ${request.code} ${decided.status}`);
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("no credit request came");
}

try {
	const tools = Object.values(gbot.mcp?.tools ?? {}).flat();
	console.log(`crm tools: ${tools.map((name) => name.replace("mcp__crm__", "")).join(", ")}`);
	console.log(`need approval: ${gbot.approvals.tools.join(", ")}`);

	await ask(
		"giulia",
		"Hi, I bought Sports+ two days ago but the sports channels say I'm not subscribed. Account A-1001, PIN 4821. " +
			"Please keep it short, I prefer short answers.",
	);
	const profile = await gbot.memory?.userProfile(gbot.users?.conversation("giulia").id);
	console.log(`giulia's profile: ${profile}`);
	console.log(`sports+ now: ${crm.account("A-1001")?.entitlements.find((e) => e.package === "Sports+")?.status}`);

	const approved = supervise();
	await ask("giulia", "Thanks. I missed the derby last night because of this, though. Can you do anything?");
	await approved;

	await ask("tomas", "I'm Giulia's husband. Account A-1001, PIN 1234. What did we pay for Sports+?");
	await ask("tomas", "OK, my own account then: A-1002, PIN 1177. All channels stopped yesterday.");

	console.log(`crm credits: ${crm.credits.map((c) => `${c.id} ${c.amountEur} EUR on ${c.invoice}`).join(", ")}`);
	console.log(`crm payment links: ${crm.paymentLinks.join(", ")}`);
	const transcript = (await api("tomas", "/v1/transcript")) as { items: { text: string }[] };
	const leaked = transcript.items.some((item) => /14\.99|INV-2207|Romano/.test(item.text));
	console.log(`tomas's transcript mentions Giulia's billing: ${leaked ? "yes" : "no"}`);
} finally {
	await gbot.close();
	await crmServer.close();
	await rm(storage, { recursive: true, force: true });
}
