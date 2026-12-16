// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A mailbox for the email channel, instead of SendGrid: gbot reads the agent's own mailbox over IMAP and sends over
// SMTP, so nothing has to reach the server from the internet. See "Email from a mailbox" in docs/PROGRAMMERS_MANUAL.md.
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { createTransport } from "nodemailer";
import type { InboundEmail, OutboundEmail } from "./email.ts";

/** Where the channel reads mail: the agent's own mailbox. */
export interface ImapSettings {
	/** The IMAP server, such as `imap.gmail.com` or `outlook.office365.com`. */
	readonly host: string;
	/** Default 993 (TLS). */
	readonly port?: number;
	/** TLS from the start. Default true on port 993; otherwise STARTTLS when the server offers it. */
	readonly secure?: boolean;
	/** The login. Default: `GBOT_EMAIL_USER`, else the channel's `from`. */
	readonly user?: string;
	/** The password or app password. Default: `GBOT_EMAIL_PASSWORD`. */
	readonly password?: string;
	/** The folder new mail arrives in. Default `INBOX`. */
	readonly mailbox?: string;
	/** How often to look for new mail, in seconds; the server's new-mail notices also wake it. Default 60. */
	readonly pollSeconds?: number;
}

/** Where the channel sends mail from. */
export interface SmtpSettings {
	/** The SMTP server, such as `smtp.gmail.com` or `smtp.office365.com`. */
	readonly host: string;
	/** Default 465 (TLS); 587 uses STARTTLS. */
	readonly port?: number;
	/** TLS from the start. Default true on port 465. */
	readonly secure?: boolean;
	/** The login. Default: the IMAP login, else `GBOT_EMAIL_USER`, else the channel's `from`. */
	readonly user?: string;
	/** Default: the IMAP password, else `GBOT_EMAIL_PASSWORD`. */
	readonly password?: string;
}

/** The part of an IMAP client the poller uses; tests give a fake. */
export interface MailboxClient {
	/** The UIDs of the unread messages, oldest first. */
	unread(): Promise<number[]>;
	/** One message, raw (RFC 5322). */
	source(uid: number): Promise<Buffer | undefined>;
	/** Mark a message read, so it is not taken again. */
	markRead(uid: number): Promise<void>;
	/** Calls `wake` when the server says new mail arrived. */
	onNewMail(wake: () => void): void;
	close(): Promise<void>;
}

/** Log in to the mailbox with imapflow and open its folder. */
export async function connectImap(settings: Required<Pick<ImapSettings, "host" | "user" | "password">> & ImapSettings) {
	const port = settings.port ?? 993;
	const client = new ImapFlow({
		host: settings.host,
		port,
		secure: settings.secure ?? port === 993,
		auth: { user: settings.user, pass: settings.password },
		logger: false,
	});
	await client.connect();
	const lock = await client.getMailboxLock(settings.mailbox ?? "INBOX");
	const wakes: (() => void)[] = [];
	client.on("exists", () => {
		for (const wake of wakes) wake();
	});
	const mailbox: MailboxClient = {
		unread: async () => {
			const found = await client.search({ seen: false }, { uid: true });
			return Array.isArray(found) ? [...found].sort((a, b) => a - b) : [];
		},
		source: async (uid) => {
			const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
			return message === false ? undefined : message.source;
		},
		markRead: async (uid) => {
			await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
		},
		onNewMail: (wake) => wakes.push(wake),
		close: async () => {
			lock.release();
			await client.logout().catch(() => client.close());
		},
	};
	return mailbox;
}

/** One raw email as the channel reads it, with the mailbox server's verdict on who sent it. */
export async function parseEmail(source: Buffer): Promise<InboundEmail | undefined> {
	const parsed = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true });
	const from = parsed.from?.value[0]?.address;
	if (from === undefined || from === "") return undefined;
	const end = source.indexOf("\r\n\r\n");
	const raw = source.subarray(0, end === -1 ? source.indexOf("\n\n") : end).toString("utf8");
	const list = (value: typeof parsed.to) =>
		value === undefined ? undefined : [value].flat().flatMap((one) => one.value.map((a) => a.address ?? ""));
	return {
		from,
		to: list(parsed.to)?.join(", "),
		cc: list(parsed.cc)?.join(", "),
		subject: parsed.subject,
		text: parsed.text,
		...(typeof parsed.html === "string" ? { html: parsed.html } : {}),
		headers: raw,
		authenticationResults: topHeader(raw, "Authentication-Results") ?? "",
	};
}

/**
 * The first (topmost) header of a name: the one the receiving server added last, which is the mailbox's own server
 * for Authentication-Results. Later ones came with the message and are not trusted.
 */
function topHeader(headers: string, name: string): string | undefined {
	const match = new RegExp(`^${name}:[ \\t]*(.*(?:\\r?\\n[ \\t].*)*)`, "im").exec(headers);
	return match?.[1]?.replace(/\r?\n[ \t]+/g, " ").trim();
}

/**
 * What the mailbox's server said about the sender's domain in Authentication-Results: `pass` when DKIM, SPF or DMARC
 * passed for it, `fail` when one failed and none passed, else `none`.
 */
export function authVerdict(results: string, sender: string): "pass" | "fail" | "none" {
	const domain = sender.split("@")[1]?.toLowerCase() ?? "";
	if (domain === "") return "fail";
	let failed = false;
	for (const part of results.split(";")) {
		const method = /\b(dkim|spf|dmarc)=(\w+)/i.exec(part);
		if (method === null) continue;
		const verdict = (method[2] as string).toLowerCase();
		const about =
			/\bheader\.d=([^\s;]+)/i.exec(part)?.[1] ??
			/\bheader\.i=[^\s;@]*@([^\s;]+)/i.exec(part)?.[1] ??
			/\bheader\.from=([^\s;]+)/i.exec(part)?.[1] ??
			/\bsmtp\.mailfrom=(?:[^\s;@]*@)?([^\s;]+)/i.exec(part)?.[1];
		if (about?.toLowerCase().replace(/[>"]$/, "") !== domain) continue;
		if (verdict === "pass") return "pass";
		if (verdict === "fail" || verdict === "softfail" || verdict === "permerror") failed = true;
	}
	return failed ? "fail" : "none";
}

export interface PollerOptions {
	readonly connect: () => Promise<MailboxClient>;
	/** Take one email; resolves true once it is handled (stored or dropped), so it is marked read. */
	readonly take: (email: InboundEmail) => Promise<boolean>;
	readonly pollSeconds?: number;
	/** Waits after a failed connection or poll, in ms, longest last. */
	readonly retryMs?: readonly number[];
	readonly onLog?: (line: string) => void;
}

const RETRY_MS = [5_000, 15_000, 30_000, 60_000, 300_000];

/**
 * Reads the mailbox: every `pollSeconds`, and when the server says new mail arrived, it takes each unread message in
 * order and marks it read once taken. A message that could not be stored stays unread and is tried at the next poll;
 * one taken twice is dropped as a repeat by its Message-ID.
 */
export class MailboxPoller {
	private readonly options: PollerOptions;
	private readonly stop = new AbortController();
	private client: MailboxClient | undefined;
	private running: Promise<void> | undefined;
	private wake: (() => void) | undefined;
	private again = false;

	constructor(options: PollerOptions) {
		this.options = options;
	}

	start(): void {
		this.running ??= this.loop();
	}

	async close(): Promise<void> {
		this.stop.abort();
		this.wake?.();
		await this.running;
		await this.client?.close().catch(() => undefined);
		this.client = undefined;
	}

	private sleep(ms: number): Promise<void> {
		return new Promise<void>((done) => {
			if (this.again) {
				this.again = false;
				return done();
			}
			const timer = setTimeout(finish, ms);
			function finish() {
				clearTimeout(timer);
				done();
			}
			this.wake = finish;
		}).then(() => {
			this.wake = undefined;
		});
	}

	private async loop(): Promise<void> {
		const signal = this.stop.signal;
		const retry = this.options.retryMs ?? RETRY_MS;
		let failures = 0;
		while (!signal.aborted) {
			try {
				if (this.client === undefined) {
					this.client = await this.options.connect();
					this.client.onNewMail(() => {
						if (this.wake === undefined) this.again = true;
						else this.wake();
					});
					this.options.onLog?.("email: reading the mailbox");
				}
				await this.once(this.client);
				failures = 0;
				await this.sleep((this.options.pollSeconds ?? 60) * 1000);
			} catch (error) {
				if (signal.aborted) break;
				const delay = retry[Math.min(failures, retry.length - 1)] ?? 60_000;
				failures++;
				this.options.onLog?.(
					`email: the mailbox failed, trying again in ${Math.round(delay / 1000)} s: ${(error as Error).message}`,
				);
				await this.client?.close().catch(() => undefined);
				this.client = undefined;
				await this.sleep(delay);
			}
		}
	}

	private async once(client: MailboxClient): Promise<void> {
		for (const uid of await client.unread()) {
			if (this.stop.signal.aborted) return;
			const source = await client.source(uid);
			const email = source === undefined ? undefined : await parseEmail(source).catch(() => undefined);
			if (email === undefined) {
				this.options.onLog?.(`email: dropped: message ${uid} has no sender`);
				await client.markRead(uid);
				continue;
			}
			// Not taken: it stays unread, and this poll stops so mail is taken in order.
			if (!(await this.options.take(email))) return;
			await client.markRead(uid);
		}
	}
}

/** Sends the channel's mail over SMTP with nodemailer. */
export function smtpSender(
	settings: Required<Pick<SmtpSettings, "host" | "user" | "password">> & SmtpSettings,
	from: { address: string; name: string },
): { send(email: OutboundEmail & { references?: string }): Promise<void>; verify(): Promise<void>; close(): void } {
	const port = settings.port ?? 465;
	const transport = createTransport({
		host: settings.host,
		port,
		secure: settings.secure ?? port === 465,
		auth: { user: settings.user, pass: settings.password },
	});
	return {
		send: async (email) => {
			await transport.sendMail({
				from: { address: from.address, name: from.name },
				to: email.to,
				...(email.cc === undefined ? {} : { cc: email.cc }),
				subject: email.subject,
				text: email.text,
				...(email.inReplyTo === undefined
					? {}
					: { inReplyTo: email.inReplyTo, references: email.references ?? email.inReplyTo }),
			});
		},
		verify: async () => {
			await transport.verify();
		},
		close: () => transport.close(),
	};
}
