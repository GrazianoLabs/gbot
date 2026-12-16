// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The email channel end to end, offline: this program plays both SendGrid (a fake Mail Send API that prints what it
// is asked to send) and the owner (it posts emails to the server's Inbound Parse webhook, the way SendGrid does).
// The agent is the example's own, with an echo model unless ANTHROPIC_API_KEY is set.
// To run it for real, see gbot.config.ts and the manual's "Email" section.
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { echoModels, resolveConfig, startGbot } from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const owner = "owner@example.com";
const secret = "example-inbound-secret-0123";

// The fake SendGrid: print each email the server sends. Its first answer is an outage, so the reply is retried.
let sent = 0;
let down = 1;
const sendgrid = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const mail = JSON.parse(body) as {
			personalizations: { to: { email: string }[] }[];
			subject: string;
			content: { value: string }[];
			headers?: Record<string, string>;
		};
		if (down > 0) {
			down--;
			response.writeHead(503).end("try again later");
			return;
		}
		const to = mail.personalizations[0]?.to[0]?.email;
		const thread = mail.headers?.["In-Reply-To"] ? ` (in reply to ${mail.headers["In-Reply-To"]})` : "";
		console.log(`sendgrid: to ${to}, "${mail.subject}"${thread}: ${JSON.stringify(mail.content[0]?.value)}`);
		sent++;
		response.writeHead(202).end();
	});
});
await new Promise<void>((done) => sendgrid.listen(0, "127.0.0.1", done));

// The storage is .data next to the example: emptied at each start, kept after, to look at.
const storage = join(import.meta.dirname, "..", ".data");
await rm(storage, { recursive: true, force: true });
await mkdir(storage, { recursive: true });
const echo = echoModels();
const gbot = await startGbot(
	resolveConfig({
		agent,
		...(live
			? { model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" } }
			: { model: echo.model }),
		storage,
		http: { listen: "127.0.0.1:0" },
		router: { batchMs: 0 },
		email: { from: "bot@agent.example.com", owners: [owner], apiKey: "SG.fake", inboundSecret: secret },
	}),
	{
		...(live ? {} : { models: echo.models }),
		// Retry a failed send after 200 ms here; a real server waits 10 s, then longer each time.
		retryDelaysMs: [200],
		sendgrid: { apiBase: `http://127.0.0.1:${(sendgrid.address() as AddressInfo).port}` },
		onLog: (line) => console.log(line),
	},
);

/** Post one email to the webhook the way SendGrid's Inbound Parse does: multipart form fields. */
async function inbound(fields: Record<string, string>): Promise<number> {
	const form = new FormData();
	for (const [name, value] of Object.entries(fields)) form.append(name, value);
	const response = await fetch(`${gbot.api.url}/v1/email/inbound/${secret}`, { method: "POST", body: form });
	return response.status;
}

const email = (id: string, from: string, auth: { SPF: string; dkim: string }) => ({
	from,
	to: "bot@agent.example.com",
	subject: "Quick question",
	text: "What is gbot?\n\nOn Mon, Bot wrote:\n> an older message",
	headers: `Message-ID: <${id}@example.com>\nSubject: Quick question\n`,
	envelope: JSON.stringify({ to: ["bot@agent.example.com"], from: from.replace(/.*<|>.*/g, "") }),
	...auth,
});

try {
	console.log(
		`webhook ${await inbound(email("q1", `Owner <${owner}>`, { SPF: "pass", dkim: "{@example.com : pass}" }))}: the owner's email`,
	);
	console.log(
		`webhook ${await inbound(email("q1", `Owner <${owner}>`, { SPF: "pass", dkim: "{@example.com : pass}" }))}: SendGrid retries it`,
	);
	console.log(
		`webhook ${await inbound(email("q2", "Eve <eve@evil.example>", { SPF: "pass", dkim: "{@evil.example : pass}" }))}: a stranger`,
	);
	console.log(`webhook ${await inbound(email("q3", `Owner <${owner}>`, { SPF: "fail", dkim: "" }))}: forged From`);
	const deadline = Date.now() + 60_000;
	while (sent < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	await new Promise((resolve) => setTimeout(resolve, 300));
	console.log(`replies sent: ${sent}`);
} finally {
	await gbot.close();
	sendgrid.close();
	console.log(`storage: ${join(storage, `${agent.name}.sqlite`)}`);
}
