// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A stand-in for SendGrid's Mail Send API, for trying the email channel without an account: `node fake-sendgrid.ts`,
// then start the server with SENDGRID_API_BASE=http://127.0.0.1:3025 (and any SENDGRID_API_KEY). It prints each email
// the server asks it to send and answers 202, as SendGrid does. `--down <n>` answers the first n requests 503, an outage
// the server retries. Lesson 9 of docs/TUTORIAL.md uses it.
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	options: { port: { type: "string", default: "3025" }, down: { type: "string", default: "0" } },
});
let down = Number(values.down);

interface Mail {
	readonly from: { email: string; name?: string };
	readonly personalizations: { to: { email: string }[]; cc?: { email: string }[] }[];
	readonly subject: string;
	readonly content: { type: string; value: string }[];
	readonly headers?: Record<string, string>;
}

const server = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk: Buffer) => {
		body += chunk.toString();
	});
	request.on("end", () => {
		const time = new Date().toTimeString().slice(0, 8);
		if (request.method !== "POST" || request.url !== "/v3/mail/send") {
			console.log(`${time} ${request.method} ${request.url}: 404, not the Mail Send API`);
			response.writeHead(404).end();
			return;
		}
		if (down > 0) {
			down--;
			console.log(`${time} 503: down (${down} more), the server will retry`);
			response.writeHead(503).end("try again later");
			return;
		}
		const mail = JSON.parse(body) as Mail;
		const to = mail.personalizations.flatMap((p) => p.to.map((a) => a.email)).join(", ");
		const cc = mail.personalizations.flatMap((p) => p.cc?.map((a) => a.email) ?? []).join(", ");
		console.log(`${time} 202: an email to send`);
		console.log(`  from:        ${mail.from.name ? `${mail.from.name} <${mail.from.email}>` : mail.from.email}`);
		console.log(`  to:          ${to}${cc ? `\n  cc:          ${cc}` : ""}`);
		console.log(`  subject:     ${mail.subject}`);
		for (const [name, value] of Object.entries(mail.headers ?? {}))
			console.log(`  ${`${name}:`.padEnd(12)} ${value}`);
		console.log(`  key:         ${request.headers.authorization?.replace(/^Bearer (.{6}).*/, "Bearer $1...")}`);
		for (const line of (mail.content[0]?.value ?? "").split("\n")) console.log(`  | ${line}`);
		response.writeHead(202).end();
	});
});
server.listen(Number(values.port), "127.0.0.1", () => {
	console.log(`fake SendGrid on http://127.0.0.1:${values.port}${down > 0 ? `, down for the first ${down}` : ""}`);
});
