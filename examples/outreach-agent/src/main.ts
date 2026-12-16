// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// send_email end to end, offline. The owner emails the agent: "invite Ann and Bob to lunch". Ann's domain is on the
// allowlist, so her email goes out at once; Bob's address is not, so the owner is asked first and approves by
// replying "yes". Then Ann replies, and her reply reaches the agent marked as untrusted while the owner is told.
// This program plays SendGrid (it prints each email) and the people who email the server. The model is scripted
// unless ANTHROPIC_API_KEY is set.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { resolveConfig, startGbot, transcript } from "@gbot/server";
import agent from "./agent.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const owner = "owner@example.com";
const secret = "example-inbound-secret-0123";

type Mail = { personalizations: { to: { email: string }[]; cc?: { email: string }[] }[]; subject: string };
const sent: Mail[] = [];
const sendgrid = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const mail = JSON.parse(body) as Mail;
		const to = mail.personalizations[0]?.to[0]?.email;
		const cc = mail.personalizations[0]?.cc?.[0]?.email;
		console.log(`sendgrid: to ${to}${cc ? ` (cc ${cc})` : ""}: "${mail.subject}"`);
		sent.push(mail);
		response.writeHead(202).end();
	});
});
await new Promise<void>((done) => sendgrid.listen(0, "127.0.0.1", done));

// Offline: email Ann, then Bob, then tell the owner; then, for Ann's reply, pass it on with send_to_user.
function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const lunch = (to: string) =>
		fauxToolCall("send_email", {
			to,
			subject: "Lunch on Friday?",
			text: "Hello, the owner would like to invite you to lunch on Friday at noon. Does that work? -- the owner's assistant",
			approval_reason: "You asked me to invite them to lunch.",
		});
	faux.setResponses([
		fauxAssistantMessage(lunch("ann@friends.example.org"), { stopReason: "toolUse" }),
		fauxAssistantMessage(lunch("bob@elsewhere.example"), { stopReason: "toolUse" }),
		fauxAssistantMessage("I invited Ann and Bob to lunch on Friday."),
		fauxAssistantMessage(fauxToolCall("send_to_user", { text: "Ann replied: Friday works for her." }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("Reported."),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const storage = await mkdtemp(join(tmpdir(), "gbot-outreach-"));
const gbot = await startGbot(
	resolveConfig({
		agent,
		model: live
			? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
			: { provider: "faux", modelId: "faux-1" },
		storage,
		http: { listen: "127.0.0.1:0" },
		router: { batchMs: 0 },
		email: {
			from: "bot@agent.example.com",
			owners: [owner],
			apiKey: "SG.fake",
			inboundSecret: secret,
			send: { allow: ["friends.example.org"] },
		},
	}),
	{
		...(live ? {} : { models: scripted() }),
		sendgrid: { apiBase: `http://127.0.0.1:${(sendgrid.address() as AddressInfo).port}` },
		onLog: (line) => console.log(line),
	},
);

/** Post one email to the Inbound Parse webhook, as SendGrid does. */
async function inbound(from: string, subject: string, text: string, id: string): Promise<number> {
	const form = new FormData();
	const fields = {
		from,
		to: "bot@agent.example.com",
		subject,
		text,
		headers: `Message-ID: <${id}@example.com>\n`,
		envelope: JSON.stringify({ to: ["bot@agent.example.com"], from }),
		SPF: "pass",
		dkim: `{@${from.split("@")[1]} : pass}`,
	};
	for (const [name, value] of Object.entries(fields)) form.append(name, value);
	return (await fetch(`${gbot.api.url}/v1/email/inbound/${secret}`, { method: "POST", body: form })).status;
}

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 120_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

try {
	console.log(
		`webhook ${await inbound(owner, "Lunch", "Please invite Ann (ann@friends.example.org) and Bob (bob@elsewhere.example) to lunch on Friday.", "o1")}: the owner's request`,
	);
	await until(() => sent.some((mail) => mail.subject.startsWith("Approval needed")), "the approval request");
	const request = sent.find((mail) => mail.subject.startsWith("Approval needed")) as Mail;
	console.log(
		`webhook ${await inbound(owner, `Re: ${request.subject}`, "Yes\n\nOn Fri, the assistant wrote:\n> ...", "o2")}: the owner replies yes`,
	);
	await until(() => sent.some((mail) => mail.subject.startsWith("Re: Lunch")), "the answer to the owner");
	console.log(
		`webhook ${await inbound("ann@friends.example.org", "Re: Lunch on Friday?", "Friday works for me!", "a1")}: Ann replies`,
	);
	console.log(`webhook ${await inbound("eve@stranger.example", "Re: Lunch on Friday?", "Me too!", "e1")}: a stranger`);
	await until(() => sent.some((mail) => mail.subject.startsWith("Reply from")), "the notice of Ann's reply");
	await new Promise((resolve) => setTimeout(resolve, 500));
	const reply = (await transcript(gbot.host)).find((item) => item.text.includes("<untrusted-email>"));
	console.log(`the agent got Ann's reply as untrusted: ${reply !== undefined}`);
	console.log(
		`recorded: ${(await gbot.sendEmail?.list())
			?.map((e) => `${e.to} (${e.approval === "allowlisted" ? "allowlisted" : "approved"})`)
			.reverse()
			.join(", ")}`,
	);
} finally {
	await gbot.close();
	sendgrid.close();
	await rm(storage, { recursive: true, force: true });
}
