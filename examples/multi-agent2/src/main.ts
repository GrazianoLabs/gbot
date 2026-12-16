// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The milestone 4 server, offline: this directory's gbot.config.ts with a temporary storage, a free port, echo models
// (unless ANTHROPIC_API_KEY is set) and a fake SendGrid that prints what it is asked to send. The program plays the
// owner: it asks each agent over HTTP, then emails each one through the shared Inbound Parse URL. To run it for real,
// see gbot.config.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { echoModels, resolveConfig, startGbot } from "@gbot/server";
import config from "../gbot.config.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const owner = "owner@example.com";
const secret = "example-inbound-secret-0123";
const token = "example-api-token-0123456789";
const addresses: Record<string, string> = {
	"mail-assistant": "bot@agent.example.com",
	researcher: "research@agent.example.com",
};

let sent = 0;
const sendgrid = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const mail = JSON.parse(body) as {
			from: { email: string; name?: string };
			subject: string;
			content: { value: string }[];
		};
		const from = `${mail.from.name} <${mail.from.email}>`;
		console.log(`sendgrid: from ${from}, "${mail.subject}": ${JSON.stringify(mail.content[0]?.value)}`);
		sent++;
		response.writeHead(202).end();
	});
});
await new Promise<void>((done) => sendgrid.listen(0, "127.0.0.1", done));

const storage = await mkdtemp(join(tmpdir(), "gbot-multi2-"));
const echo = echoModels();
const gbot = await startGbot(
	resolveConfig({
		...config,
		// Offline: no telemetry, Telegram or GitHub, even when their secrets are in the environment.
		telemetry: undefined,
		storage,
		http: { listen: "127.0.0.1:0", token },
		agents: (config.agents ?? []).map((entry) => ({
			...entry,
			telegram: undefined,
			mcp: undefined,
			...(live ? {} : { model: echo.model }),
			router: { batchMs: 0 },
			email: {
				from: addresses[entry.agent.name] ?? "nobody@agent.example.com",
				fromName: entry.agent.name === "researcher" ? "gbot-researcher" : "gbot-assistant",
				owners: [owner],
				apiKey: "SG.fake",
				inboundSecret: secret,
			},
		})),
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
	for (const name of ["mail-assistant", "researcher"]) {
		const { body } = await api(`/v1/agents/${name}/messages`, { text: `Hello ${name}`, wait: true });
		console.log(`http ${name}: ${JSON.stringify(body.text)}`);
	}
	console.log(`webhook ${await inbound("bot@agent.example.com", "e1")}: email to mail-assistant`);
	console.log(`webhook ${await inbound("research@agent.example.com", "e2")}: email to the researcher`);
	const deadline = Date.now() + 60_000;
	while (sent < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	console.log(`replies sent: ${sent}`);
} finally {
	await gbot.close();
	sendgrid.close();
	await rm(storage, { recursive: true, force: true });
}
