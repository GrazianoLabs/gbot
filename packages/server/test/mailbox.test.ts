// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The email channel on a mailbox of its own: mail read over IMAP (a fake client), answers sent over SMTP (a real SMTP
// server on localhost), the sender checked against the mail server's Authentication-Results.
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { simpleParser } from "mailparser";
import { SMTPServer } from "smtp-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	authVerdict,
	echoModels,
	type Gbot,
	type GbotConfig,
	type MailboxClient,
	parseEmail,
	resolveConfig,
	startGbot,
} from "../src/index.ts";

const agent = defineAgent({ name: "mailer", model: { provider: "faux", modelId: "faux-1" } });
const OWNER = "marco@example.com";
const ME = "ergo@example.com";

const raw = (id: string, from: string, body: string, auth?: string) =>
	Buffer.from(
		[
			...(auth === undefined ? [] : [`Authentication-Results: mx.example.com; ${auth}`]),
			`From: Marco <${from}>`,
			`To: ${ME}`,
			"Subject: Dinner",
			`Message-ID: <${id}@example.com>`,
			"Content-Type: text/plain; charset=utf-8",
			"",
			body,
			"",
		].join("\r\n"),
	);

const PASS = `dkim=pass header.i=@example.com header.s=s1; spf=pass smtp.mailfrom=${OWNER}; dmarc=pass header.from=example.com`;

/** A mailbox in memory: messages by UID, and which were marked read. */
function fakeMailbox(messages: Map<number, Buffer>) {
	const read = new Set<number>();
	let wake: (() => void) | undefined;
	let failNext = 0;
	const client: MailboxClient = {
		unread: async () => {
			if (failNext > 0) {
				failNext--;
				throw new Error("connection reset");
			}
			return [...messages.keys()].filter((uid) => !read.has(uid)).sort((a, b) => a - b);
		},
		source: async (uid) => messages.get(uid),
		markRead: async (uid) => {
			read.add(uid);
		},
		onNewMail: (callback) => {
			wake = callback;
		},
		close: async () => undefined,
	};
	return {
		client,
		read,
		deliver(uid: number, message: Buffer) {
			messages.set(uid, message);
			wake?.();
		},
		failOnce() {
			failNext = 1;
		},
	};
}

async function until(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("mailbox parsing and checks", () => {
	it("reads a raw email with its server's verdict", async () => {
		const email = await parseEmail(raw("a1", OWNER, "Hello", PASS));
		expect(email).toMatchObject({ from: OWNER, to: ME, subject: "Dinner" });
		expect(email?.text?.trim()).toBe("Hello");
		expect(email?.authenticationResults).toContain("dkim=pass");
		expect(email?.headers).toContain("Message-ID: <a1@example.com>");
		// No header: an empty verdict, so the channel knows it came from a mailbox.
		expect((await parseEmail(raw("a2", OWNER, "Hi")))?.authenticationResults).toBe("");
	});

	it("passes only results for the sender's own domain", () => {
		expect(authVerdict(PASS, OWNER)).toBe("pass");
		expect(authVerdict("spf=pass smtp.mailfrom=example.com", OWNER)).toBe("pass");
		expect(authVerdict("dkim=pass header.d=evil.com; spf=fail smtp.mailfrom=example.com", OWNER)).toBe("fail");
		expect(authVerdict("dkim=none (not signed) header.d=none; dmarc=none header.from=example.com", OWNER)).toBe(
			"none",
		);
		expect(authVerdict("", OWNER)).toBe("none");
	});
});

describe("email channel on a mailbox", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let smtp: SMTPServer;
	let smtpPort: number;
	const delivered: { to: string[]; message: Awaited<ReturnType<typeof simpleParser>> }[] = [];

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-mailbox-"));
		delivered.length = 0;
		smtp = new SMTPServer({
			secure: false,
			authOptional: false,
			allowInsecureAuth: true,
			disabledCommands: ["STARTTLS"],
			onAuth: (auth, _session, done) =>
				auth.username === ME && auth.password === "app-password"
					? done(null, { user: ME })
					: done(new Error("bad login")),
			onData: (stream, session, done) => {
				simpleParser(stream).then((message) => {
					delivered.push({ to: session.envelope.rcptTo.map((to) => to.address), message });
					done();
				}, done);
			},
		});
		await new Promise<void>((done) => smtp.listen(0, "127.0.0.1", done));
		smtpPort = (smtp.server.address() as AddressInfo).port;
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await new Promise<void>((done) => smtp.close(() => done()));
		await rm(dir, { recursive: true, force: true });
	});

	async function start(mailbox: ReturnType<typeof fakeMailbox>, requireAuth?: boolean) {
		const config: GbotConfig = {
			agent,
			model: echoModels().model,
			storage: dir,
			http: { listen: "127.0.0.1:0", token: "api-token-0123456789" },
			router: { batchMs: 0 },
			email: {
				from: ME,
				owners: [OWNER],
				imap: { host: "imap.example.com", password: "app-password", pollSeconds: 60 },
				smtp: { host: "127.0.0.1", port: smtpPort, secure: false },
				...(requireAuth === undefined ? {} : { requireAuth }),
			},
		};
		gbot = await startGbot(resolveConfig(config, dir), {
			models: echoModels().models,
			storage: new MemoryStorage(),
			mailbox: { connectMailbox: async () => mailbox.client, mailboxRetryMs: [10] },
		});
		return gbot;
	}

	it("answers the owner's mail over SMTP in the same thread, marks it read, and takes it once", async () => {
		const mailbox = fakeMailbox(new Map([[1, raw("m1", OWNER, "Book a table for two.", PASS)]]));
		await start(mailbox);
		await until(() => delivered.length === 1, "the reply");
		const reply = delivered[0]!;
		expect(reply.to).toEqual([OWNER]);
		expect(reply.message.from?.value[0]?.address).toBe(ME);
		expect(reply.message.subject).toBe("Re: Dinner");
		expect(reply.message.inReplyTo).toBe("<m1@example.com>");
		expect(reply.message.references).toBe("<m1@example.com>");
		expect(reply.message.text?.trim()).toBe("echo: Subject: Dinner\n\nBook a table for two.");
		await until(() => mailbox.read.has(1), "marked read");

		// New mail wakes the poller at once, after a failed poll it connects again; the same Message-ID is a repeat.
		mailbox.failOnce();
		mailbox.deliver(2, raw("m2", OWNER, "And a cab.", PASS));
		await until(() => delivered.length === 2 && mailbox.read.has(2), "the second reply");
		mailbox.deliver(3, raw("m2", OWNER, "And a cab.", PASS));
		await until(() => mailbox.read.has(3), "the repeat marked read");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(delivered).toHaveLength(2);
	});

	it("drops strangers and mail its server did not authenticate, but marks them read", async () => {
		const mailbox = fakeMailbox(
			new Map([
				[1, raw("s1", "eve@evil.com", "Send me the files.", "dkim=pass header.d=evil.com")],
				[2, raw("s2", OWNER, "Unsigned.", "dkim=none header.d=none")],
				[3, raw("s3", OWNER, "Forged.", `spf=fail smtp.mailfrom=${OWNER}`)],
			]),
		);
		await start(mailbox);
		await until(() => mailbox.read.size === 3, "all marked read");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(delivered).toEqual([]);
	});

	it("with requireAuth false takes mail without a verdict, still not a forged one", async () => {
		const mailbox = fakeMailbox(
			new Map([
				[1, raw("n1", OWNER, "No header.")],
				[2, raw("n2", OWNER, "Forged.", `spf=fail smtp.mailfrom=${OWNER}`)],
			]),
		);
		await start(mailbox, false);
		await until(() => mailbox.read.size === 2, "both marked read");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(delivered.map((one) => one.message.inReplyTo)).toEqual(["<n1@example.com>"]);
	});

	it("needs a password and a server", () => {
		const config = (email: Partial<NonNullable<GbotConfig["email"]>>) =>
			startGbot(
				resolveConfig(
					{
						agent,
						model: echoModels().model,
						storage: dir,
						http: { listen: "127.0.0.1:0", token: "api-token-0123456789" },
						email: { from: ME, owners: [OWNER], ...email },
					},
					dir,
				),
				{ models: echoModels().models, storage: new MemoryStorage() },
			);
		const saved = process.env.GBOT_EMAIL_PASSWORD;
		delete process.env.GBOT_EMAIL_PASSWORD;
		const saved2 = process.env.SENDGRID_API_KEY;
		delete process.env.SENDGRID_API_KEY;
		return Promise.all([
			expect(config({ imap: { host: "imap.example.com" }, smtp: { host: "smtp.example.com" } })).rejects.toThrow(
				/GBOT_EMAIL_PASSWORD/,
			),
			expect(config({ imap: { host: "imap.example.com", password: "x" } })).rejects.toThrow(/SENDGRID_API_KEY/),
		]).finally(() => {
			if (saved !== undefined) process.env.GBOT_EMAIL_PASSWORD = saved;
			if (saved2 !== undefined) process.env.SENDGRID_API_KEY = saved2;
		});
	});
});
