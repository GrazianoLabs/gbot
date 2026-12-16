// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	authenticated,
	echoModels,
	type Gbot,
	type GbotConfig,
	header,
	resolveConfig,
	startGbot,
	stripQuoted,
} from "../src/index.ts";

const agent = defineAgent({ name: "mailer", model: { provider: "faux", modelId: "faux-1" } });
const SECRET = "inbound-secret-0123456789";
const OWNER = "marco@example.com";

interface Sent {
	authorization?: string;
	body: {
		personalizations: { to: { email: string }[] }[];
		from: { email: string; name: string };
		subject: string;
		content: { type: string; value: string }[];
		headers?: Record<string, string>;
	};
}

/** A stand-in for SendGrid's Mail Send API that records what it was sent. */
async function fakeSendGrid(): Promise<{ server: Server; base: string; sent: Sent[] }> {
	const sent: Sent[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => {
			body += chunk.toString();
		});
		request.on("end", () => {
			sent.push({ authorization: request.headers.authorization, body: JSON.parse(body) as Sent["body"] });
			response.writeHead(202).end();
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sent };
}

function parsedEmail(fields: Record<string, string>): FormData {
	const form = new FormData();
	for (const [name, value] of Object.entries(fields)) form.append(name, value);
	return form;
}

const fromOwner = (extra: Record<string, string> = {}) =>
	parsedEmail({
		from: `Marco <${OWNER}>`,
		to: "bot@agent.example.com",
		subject: "Dinner",
		text: "Book a table for two at eight.\n\nOn Mon, 2 Nov 2026 at 18:00, Bot wrote:\n> earlier text",
		headers: "Message-ID: <abc-1@example.com>\nSubject: Dinner\n",
		envelope: JSON.stringify({ to: ["bot@agent.example.com"], from: OWNER }),
		SPF: "pass",
		dkim: "{@example.com : pass}",
		...extra,
	});

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("email channel", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let sendgrid: Awaited<ReturnType<typeof fakeSendGrid>>;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-email-"));
		sendgrid = await fakeSendGrid();
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		sendgrid.server.close();
		await rm(dir, { recursive: true, force: true });
	});

	async function start(models = echoModels().models, email: Partial<NonNullable<GbotConfig["email"]>> = {}) {
		const config: GbotConfig = {
			agent,
			model: echoModels().model,
			storage: dir,
			http: { listen: "127.0.0.1:0", token: "api-token-0123456789" },
			router: { batchMs: 0 },
			email: { from: "bot@agent.example.com", owners: [OWNER], apiKey: "SG.test", inboundSecret: SECRET, ...email },
		};
		gbot = await startGbot(resolveConfig(config, dir), {
			models,
			storage: new MemoryStorage(),
			sendgrid: { apiBase: sendgrid.base },
		});
		return gbot;
	}

	const post = (form: FormData, secret = SECRET) =>
		fetch(`${gbot!.api.url}/v1/email/inbound/${secret}`, { method: "POST", body: form });

	it("answers an owner's email with a reply in the same thread", async () => {
		await start();
		const response = await post(fromOwner());
		expect(response.status).toBe(200);
		await until(() => sendgrid.sent.length === 1, "the reply");
		const [reply] = sendgrid.sent;
		expect(reply!.authorization).toBe("Bearer SG.test");
		expect(reply!.body).toMatchObject({
			personalizations: [{ to: [{ email: OWNER }] }],
			from: { email: "bot@agent.example.com", name: "mailer" },
			subject: "Re: Dinner",
			// The quoted earlier message is cut; the subject is kept.
			content: [{ type: "text/plain", value: "echo: Subject: Dinner\n\nBook a table for two at eight." }],
			headers: { "In-Reply-To": "<abc-1@example.com>", References: "<abc-1@example.com>" },
		});
		// SendGrid retrying the same email is a repeat: no second answer.
		expect((await post(fromOwner())).status).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(sendgrid.sent).toHaveLength(1);
	});

	it("drops mail from strangers and forged mail, and refuses a wrong secret", async () => {
		await start();
		expect((await post(fromOwner(), "wrong-secret-0123456789")).status).toBe(404);
		expect((await post(fromOwner({ from: "eve@evil.example" }))).status).toBe(200);
		// From says the owner, but nothing authenticates the owner's domain.
		const forged = fromOwner({ SPF: "fail", dkim: "{@evil.example : pass}", headers: "Message-ID: <f@x>\n" });
		expect((await post(forged)).status).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(sendgrid.sent).toEqual([]);
		expect(
			(await (
				await fetch(`${gbot!.api.url}/v1/transcript`, {
					headers: { authorization: "Bearer api-token-0123456789" },
				})
			).json()) as { items: unknown[] },
		).toEqual({ items: [] });
	});

	it("emails send_to_user messages to the first owner", async () => {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("send_to_user", { text: "Your report is ready." }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done."),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		await start(models);
		gbot!.router.accept({ channel: "routine", text: "Make the report.", priority: "background" });
		await until(() => sendgrid.sent.length === 1, "the notification");
		expect(sendgrid.sent[0]!.body).toMatchObject({
			personalizations: [{ to: [{ email: OWNER }] }],
			subject: "From mailer",
			content: [{ value: "Your report is ready." }],
		});
	});

	it("reads headers, authentication results and replies", () => {
		expect(header("Subject: x\nMessage-ID:\n <long@id>\nX: y", "Message-ID")).toBe("<long@id>");
		expect(header("Subject: x", "Message-ID")).toBeNull();
		expect(authenticated({ dkim: "{@gmail.com : pass}" }, "a@gmail.com")).toBe(true);
		expect(authenticated({ dkim: "{@gmail.com : fail}" }, "a@gmail.com")).toBe(false);
		expect(authenticated({ SPF: "pass", envelope: '{"from":"a@gmail.com"}' }, "a@gmail.com")).toBe(true);
		expect(authenticated({ SPF: "pass", envelope: '{"from":"x@other.com"}' }, "a@gmail.com")).toBe(false);
		expect(stripQuoted("Yes, do it.\n\n-----Original Message-----\nFrom: bot")).toBe("Yes, do it.");
		expect(stripQuoted("Thanks!\n> old\n> lines\n")).toBe("Thanks!");
		expect(stripQuoted("Line one\n> a quote\nmy answer to it")).toBe("Line one\n> a quote\nmy answer to it");
	});
});
