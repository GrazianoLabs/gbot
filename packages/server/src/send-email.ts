// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The `send_email` tool: the agent emails people other than the owner. Addresses on the config's allowlist, within
// the daily caps, are sent at once; anything else waits for the owner's approval. Every email is recorded, and replies
// from its recipients come back to the agent as untrusted mail. See "Emailing other people" in
// docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTool, type Extension, type JsonObject } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { AgentHost } from "./agent-host.ts";
import { type Approvals, refused } from "./approvals.ts";
import type { Delivery } from "./delivery.ts";

/** What the agent may send without asking. Set as `email.send` in the config. */
export interface SendEmailSettings {
	/**
	 * Addresses (`ann@example.com`) and domains (`example.com`, which also covers its subdomains) the agent may email
	 * without the owner's approval. Default: none, so every email needs approval.
	 */
	readonly allow?: readonly string[];
	/** Emails a day (any 24 hours) the agent sends without asking; beyond it each one needs approval. Default 20. */
	readonly perDay?: number;
	/** The same, for one recipient. Default 5. */
	readonly perRecipientPerDay?: number;
	/** Copy the owner on every email. Default true. */
	readonly ccOwner?: boolean;
	/** Give the agent replies from the people it emailed, marked as untrusted. Default true. */
	readonly replies?: boolean;
}

/** One email the agent sent, as `GET /v1/sent` lists it. */
export type SentEmail = {
	readonly to: string;
	readonly cc: string | null;
	readonly subject: string;
	readonly text: string;
	readonly at: string;
	/** `allowlisted`, or the approval request's code. */
	readonly approval: string;
};

type Store = { emails: { [taskId: string]: SentEmail } };

export const SentDoc = defineDoc<Store>({
	kind: "gbot.sent",
	version: 1,
	scope: "session",
	initial: () => ({ emails: {} }),
	// A full copy every 50 changes, so reading it never replays a long history.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

const DAY_MS = 24 * 3_600_000;
const KEPT = 1000;
/** How long a sent email's thread takes replies. */
const THREAD_MS = 30 * DAY_MS;

export interface SendEmailOptions extends SendEmailSettings {
	/** The owner's address: copied, and told about replies. */
	readonly owner: string;
	readonly delivery: Delivery;
	/** Asks the owner when an email needs approval; without it, such an email is refused. */
	readonly approvals?: Approvals;
	readonly onLog?: (line: string) => void;
}

/**
 * The `send_email` tool and its record. Make one, pass `sendEmail.extension` to the agent and `attach()` the open host;
 * the email channel sends what it stores, and asks `thread()` whether a stranger's email is a reply.
 */
export class SendEmail {
	readonly extension: Extension;
	private readonly options: SendEmailOptions;
	private readonly allow: readonly string[];
	private host?: AgentHost;
	/** Recent emails, for `thread()`, which must answer without a commit. */
	private recent: SentEmail[] = [];

	constructor(options: SendEmailOptions) {
		this.options = options;
		this.allow = (options.allow ?? []).map((entry) => entry.trim().toLowerCase().replace(/^@/, ""));
		for (const [name, value] of [
			["perDay", options.perDay],
			["perRecipientPerDay", options.perRecipientPerDay],
		] as const) {
			if (value !== undefined && !(Number.isInteger(value) && value >= 0)) {
				throw new TypeError(`email.send.${name} must be a whole number, 0 or more`);
			}
		}
		this.extension = defineExtension({
			name: "gbot.send-email",
			tools: [
				defineTool({
					name: "send_email",
					description:
						"Send an email from your address to someone other than the owner. The owner is copied. Sending to " +
						"an address the owner has not allowed, or more than a few a day, waits for the owner's approval. " +
						"Your answers to the owner's own emails reach them without this tool.",
					parameters: Type.Object({
						to: Type.String({ description: "One recipient's address." }),
						subject: Type.String(),
						text: Type.String({ description: "The body, as plain text." }),
						approval_reason: Type.Optional(
							Type.String({
								description:
									"One line for the owner, in case this email needs their approval: why you are sending it.",
							}),
						),
					}),
					// Reruns after a restart: it finds its stored request or email instead of sending twice.
					replay: "safe",
					execute: async (args, api, context) => {
						const to = args.to.trim().toLowerCase();
						if (!/^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/.test(to)) {
							return error(`${JSON.stringify(args.to)} is not one email address.`);
						}
						if (to === this.options.owner) {
							return error("That is the owner's address: answer the owner directly, or use send_to_user.");
						}
						const taskId = String(api.taskId);
						const done = await api.commit(async (tx) => (await tx.doc(SentDoc)).emails[taskId], context);
						if (done !== undefined) return sent(done);
						const why = this.needsApproval(to, await this.list(context), api.now());
						let approval = "allowlisted";
						if (why !== undefined) {
							const approvals = this.options.approvals;
							if (approvals === undefined) return error(`This email needs the owner's approval (${why}).`);
							const request = await approvals.ask(
								api,
								{
									tool: "send_email",
									args: { to, subject: args.subject, text: args.text, why } as JsonObject,
									reason: args.approval_reason ?? "",
								},
								context,
							);
							if (request.status !== "approved") return refused(request);
							approval = request.code;
						}
						const email = await api.commit(async (tx) => {
							const store = await tx.doc(SentDoc);
							const existing = store.emails[taskId];
							if (existing !== undefined) return existing;
							const record: SentEmail = {
								to,
								cc: (this.options.ccOwner ?? true) ? this.options.owner : null,
								subject: args.subject,
								text: args.text,
								at: new Date(api.now()).toISOString(),
								approval,
							};
							await this.options.delivery.create(tx, {
								channel: "email",
								target: { to, subject: args.subject, cc: record.cc },
								text: args.text,
							});
							store.emails[taskId] = record;
							forget(store);
							return record;
						}, context);
						this.remember(email);
						this.options.onLog?.(`email: send_email to ${to} (${approval})`);
						return sent(email);
					},
				}),
			],
		});
	}

	/** Bind to the open host, and load the recent emails `thread()` looks through. */
	async attach(host: AgentHost, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		this.host = host;
		const cutoff = Date.now() - THREAD_MS;
		this.recent = (await this.list(context)).filter((email) => Date.parse(email.at) >= cutoff).reverse();
	}

	/** The emails the agent sent, newest first (the last 1000). */
	async list(context: Context = BACKGROUND_CONTEXT): Promise<SentEmail[]> {
		const host = this.host;
		if (host === undefined) throw new Error("send_email: attach() the host first");
		const store = await host.harness.snapshot(SentDoc, context);
		return Object.values(store?.emails ?? {}).sort((a, b) => b.at.localeCompare(a.at));
	}

	/** The email the agent sent that a stranger's email answers: same person, same subject, within 30 days. */
	thread(sender: string, subject: string): SentEmail | undefined {
		if (!(this.options.replies ?? true)) return undefined;
		const topic = baseSubject(subject);
		const cutoff = Date.now() - THREAD_MS;
		return this.recent.findLast(
			(email) => email.to === sender && baseSubject(email.subject) === topic && Date.parse(email.at) >= cutoff,
		);
	}

	/** Whether an address is allowed without approval: listed itself, or in a listed domain. */
	allowed(address: string): boolean {
		const domain = address.split("@")[1] ?? "";
		return this.allow.some((entry) =>
			entry.includes("@") ? entry === address : domain === entry || domain.endsWith(`.${entry}`),
		);
	}

	/** Why an email to `to` needs the owner's approval now, or `undefined` when it does not. */
	private needsApproval(to: string, emails: readonly SentEmail[], now: number): string | undefined {
		if (!this.allowed(to)) return "the address is not on the allowlist";
		const today = emails.filter((email) => Date.parse(email.at) > now - DAY_MS);
		const perDay = this.options.perDay ?? 20;
		if (today.length >= perDay) return `${perDay} emails were sent in the last 24 hours`;
		const perRecipient = this.options.perRecipientPerDay ?? 5;
		if (today.filter((email) => email.to === to).length >= perRecipient) {
			return `${perRecipient} emails went to ${to} in the last 24 hours`;
		}
		return undefined;
	}

	private remember(email: SentEmail): void {
		if (!this.recent.includes(email)) this.recent.push(email);
		if (this.recent.length > KEPT) this.recent.shift();
	}
}

/** A subject without its `Re:` and `Fwd:` prefixes, lowercased. */
export function baseSubject(subject: string): string {
	return subject
		.trim()
		.replace(/^((re|fw|fwd|aw|sv)\s*:\s*)+/i, "")
		.trim()
		.toLowerCase();
}

function sent(email: SentEmail) {
	const how = email.approval === "allowlisted" ? "allowlisted" : `approved by the owner, request ${email.approval}`;
	return {
		output: [
			{
				type: "text" as const,
				text: `Sent to ${email.to}${email.cc ? `, copying ${email.cc}` : ""} (${how}). A failed send is retried.`,
			},
		],
	};
}

function error(text: string) {
	return { output: [{ type: "text" as const, text }], isError: true };
}

function forget(store: Store): void {
	const entries = Object.entries(store.emails);
	if (entries.length <= KEPT) return;
	entries.sort(([, a], [, b]) => a.at.localeCompare(b.at));
	for (const [taskId] of entries.slice(0, entries.length - KEPT)) delete store.emails[taskId];
}
