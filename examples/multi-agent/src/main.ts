// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// One server hosting two agents, offline: each has its own API under /v1/agents/<name>/, and one Inbound Parse URL
// sends each email to the agent it was addressed to. The program plays SendGrid (a fake Mail Send API that prints
// what it is asked to send) and the owner. Echo models unless ANTHROPIC_API_KEY is set.
// To run it for real, see gbot.config.ts.
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { echoModels, resolveConfig, startGbot } from "@gbot/server";
import { assistant, researcher } from "./agents.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const owner = "owner@example.com";
const secret = "example-inbound-secret-0123";
const token = "example-api-token-0123456789";

let sent = 0;
const sendgrid = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const mail = JSON.parse(body) as { from: { email: string }; subject: string; content: { value: string }[] };
		console.log(`sendgrid: from ${mail.from.email}, "${mail.subject}": ${JSON.stringify(mail.content[0]?.value)}`);
		sent++;
		response.writeHead(202).end();
	});
});
await new Promise<void>((done) => sendgrid.listen(0, "127.0.0.1", done));

// One SQLite file per agent, in .data next to the example: emptied at each start, kept after, to look at.
const storage = join(import.meta.dirname, "..", ".data");
await rm(storage, { recursive: true, force: true });
await mkdir(storage, { recursive: true });
const echo = echoModels();
const model = live ? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" } : echo.model;
const mailbox = (from: string) => ({ from, owners: [owner], apiKey: "SG.fake", inboundSecret: secret });
const gbot = await startGbot(
	resolveConfig({
		storage,
		http: { listen: "127.0.0.1:0", token },
		agents: [
			{ agent: assistant, model, router: { batchMs: 0 }, email: mailbox("bot@agent.example.com") },
			{ agent: researcher, model, router: { batchMs: 0 }, email: mailbox("research@agent.example.com") },
		],
	}),
	{
		...(live ? {} : { models: echo.models }),
		sendgrid: { apiBase: `http://127.0.0.1:${(sendgrid.address() as AddressInfo).port}` },
		onLog: (line) => console.log(line),
	},
);

const api = async (path: string, body?: unknown) => {
	const response = await fetch(`${gbot.api.url}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

async function inbound(to: string, id: string): Promise<number> {
	const form = new FormData();
	const fields = {
		from: `Owner <${owner}>`,
		to,
		subject: "A question",
		text: "What do you do?",
		headers: `Message-ID: <${id}@example.com>\n`,
		envelope: JSON.stringify({ to: [to], from: owner }),
		dkim: "{@example.com : pass}",
	};
	for (const [name, value] of Object.entries(fields)) form.append(name, value);
	const response = await fetch(`${gbot.api.url}/v1/email/inbound/${secret}`, { method: "POST", body: form });
	return response.status;
}

try {
	console.log(`agents: ${JSON.stringify((await api("/v1/agents")).body.agents)}`);
	for (const name of ["assistant", "researcher"]) {
		const { body } = await api(`/v1/agents/${name}/messages`, { text: `Hello ${name}`, wait: true });
		console.log(`http ${name}: ${JSON.stringify(body.text)}`);
	}
	const unscoped = await api("/v1/messages", { text: "Hello?" });
	console.log(`http unscoped ${unscoped.status}: ${unscoped.body.error}`);
	console.log(`webhook ${await inbound("research@agent.example.com", "e1")}: email to the researcher`);
	console.log(`webhook ${await inbound("nobody@agent.example.com", "e2")}: email to no agent`);
	const deadline = Date.now() + 60_000;
	while (sent < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	await new Promise((resolve) => setTimeout(resolve, 300));
	console.log(`replies sent: ${sent}`);
} finally {
	await gbot.close();
	sendgrid.close();
	console.log(`storage: ${storage}`);
}
