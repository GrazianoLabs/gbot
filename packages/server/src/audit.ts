// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The audit trail of one agent: who changed what about it, and when. Each event is an entry in a conversation of
// its own, which nothing else writes to and erasure never touches, and carries the hash of the event before it, so a
// removed or altered event breaks the chain. Events describe administrative changes (the agent's definition, its
// users, erasures); they hold no message text. See "The audit trail" in docs/PROGRAMMERS_MANUAL.md.
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Conversation, type ConversationId, defineDoc, type Harness, type Tx } from "@earendil-works/pi-durable";

/** The kind of the entries that hold audit events. */
export const AUDIT_ENTRY = "gbot.audit";

/** The `prev` of the first event: 64 zeros. */
export const AUDIT_GENESIS = "0".repeat(64);

/** Who did it. */
export interface AuditActor {
	/**
	 * `server` (the server's token), `user:<name>` (a user's token), `config` (the config file, at a start),
	 * `retention`, `recovery`, or `program` (a call from code that named nobody).
	 */
	readonly actor: string;
	/** Who the caller says it acted for, such as a staff member's ID: the `x-gbot-actor` header of an API request. */
	readonly onBehalfOf?: string;
}

/** An event to record. */
export interface AuditEventDraft extends AuditActor {
	/** What happened, such as `definition.changed` or `conversation.erased`. */
	readonly type: string;
	/** The event's own fields. Never message text. */
	readonly data: { readonly [key: string]: JsonValue };
}

/** A recorded event. */
export interface AuditEvent extends AuditEventDraft {
	/** 1 for the first event, then one more each. */
	readonly seq: number;
	/** When, as an ISO time by the server's clock. */
	readonly at: string;
	/** The `hash` of the event before, or `AUDIT_GENESIS` for the first. */
	readonly prev: string;
	/** SHA-256, in hex, of `prev`, a line feed, and the canonical JSON of the event without `prev` and `hash`. */
	readonly hash: string;
}

type AuditStore = {
	/** The conversation that holds the events. */
	conversation?: number;
	/** The last event's `seq` and `hash`. */
	seq: number;
	head: string;
};

export const AuditDoc = defineDoc<AuditStore>({
	kind: "gbot.audit",
	version: 1,
	scope: "session",
	initial: () => ({ seq: 0, head: AUDIT_GENESIS }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

/**
 * JSON with object keys in code-point order and no white space, so that the same value always gives the same text.
 * Values that JSON leaves out (`undefined`) are left out.
 */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((each) => canonicalJson(each ?? null)).join(",")}]`;
	const fields = Object.entries(value as Record<string, unknown>)
		.filter(([, each]) => each !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${fields.map(([key, each]) => `${JSON.stringify(key)}:${canonicalJson(each)}`).join(",")}}`;
}

/** The hash of an event, given the hash of the one before it. */
export function auditHash(prev: string, event: Omit<AuditEvent, "prev" | "hash">): string {
	const { seq, at, type, actor, onBehalfOf, data } = event;
	return createHash("sha256")
		.update(`${prev}\n${canonicalJson({ seq, at, type, actor, onBehalfOf, data })}`)
		.digest("hex");
}

/** What `verifyAuditChain()` found. */
export interface AuditVerdict {
	/** Every event follows the one before it and has the hash its content gives. */
	readonly ok: boolean;
	/** Events checked. */
	readonly events: number;
	/** The last event's `seq` and `hash`: what to anchor elsewhere. */
	readonly head: { readonly seq: number; readonly hash: string };
	/** The `seq` of the first event that does not fit, and why. */
	readonly brokenAt?: number;
	readonly problem?: string;
}

/**
 * Check a chain of events, oldest first: each `seq` one more than the last, each `prev` the hash before it, each
 * `hash` the hash of its content. `from` is the event the list continues after; default the start of the chain.
 */
export function verifyAuditChain(
	events: readonly AuditEvent[],
	from: { readonly seq: number; readonly hash: string } = { seq: 0, hash: AUDIT_GENESIS },
): AuditVerdict {
	let { seq, hash } = from;
	let checked = 0;
	for (const event of events) {
		const broken = (problem: string): AuditVerdict => ({
			ok: false,
			events: checked,
			head: { seq, hash },
			brokenAt: event.seq,
			problem,
		});
		if (event.seq !== seq + 1) return broken(`event ${seq + 1} is missing`);
		if (event.prev !== hash) return broken("`prev` is not the hash of the event before");
		if (event.hash !== auditHash(event.prev, event)) return broken("`hash` is not the hash of the event's content");
		seq = event.seq;
		hash = event.hash;
		checked++;
	}
	return { ok: true, events: checked, head: { seq, hash } };
}

const PAGE = 200;

/** The audit trail of one agent. `AgentHost` has one as `host.audit`. */
export class Audit {
	private readonly harness: Harness;
	private readonly root: Conversation;
	private readonly now: () => number;

	constructor(harness: Harness, root: Conversation, options: { readonly now?: () => number } = {}) {
		this.harness = harness;
		this.root = root;
		this.now = options.now ?? Date.now;
	}

	/**
	 * Record an event inside a commit, so that it is stored together with the change it describes, or not at all.
	 * The first event makes the conversation that holds the trail.
	 */
	async record(tx: Tx, draft: AuditEventDraft): Promise<AuditEvent> {
		const doc = await tx.doc(AuditDoc);
		if (doc.conversation === undefined) {
			const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
			doc.conversation = created.id as unknown as number;
		}
		const body = {
			seq: doc.seq + 1,
			at: new Date(this.now()).toISOString(),
			type: draft.type,
			actor: draft.actor,
			...(draft.onBehalfOf === undefined ? {} : { onBehalfOf: draft.onBehalfOf }),
			data: draft.data,
		};
		const event: AuditEvent = { ...body, prev: doc.head, hash: auditHash(doc.head, body) };
		await tx.appendEntry(doc.conversation as unknown as ConversationId, {
			kind: AUDIT_ENTRY,
			data: event as unknown as JsonValue,
		});
		doc.seq = event.seq;
		doc.head = event.hash;
		return event;
	}

	/** Record an event in a commit of its own. */
	append(draft: AuditEventDraft, context: Context = BACKGROUND_CONTEXT): Promise<AuditEvent> {
		return this.root.commit((tx) => this.record(tx, draft), context);
	}

	/** The last event's `seq` and `hash`; `seq` 0 before the first. */
	async head(context: Context = BACKGROUND_CONTEXT): Promise<{ seq: number; hash: string }> {
		const doc = await this.harness.snapshot(AuditDoc, context);
		return { seq: doc?.seq ?? 0, hash: doc?.head ?? AUDIT_GENESIS };
	}

	/** Events with a `seq` above `after`, oldest first, at most `limit` (default 200). */
	async events(
		query: { readonly after?: number; readonly limit?: number } = {},
		context: Context = BACKGROUND_CONTEXT,
	): Promise<AuditEvent[]> {
		const after = query.after ?? 0;
		const limit = query.limit ?? PAGE;
		const found: AuditEvent[] = [];
		for await (const event of this.all(context)) {
			if (event.seq <= after) continue;
			found.push(event);
			if (found.length >= limit) break;
		}
		return found;
	}

	/** Read the whole trail back and check its chain, and that it ends where the agent's record of its head says. */
	async verify(context: Context = BACKGROUND_CONTEXT): Promise<AuditVerdict> {
		const events: AuditEvent[] = [];
		for await (const event of this.all(context)) events.push(event);
		const verdict = verifyAuditChain(events);
		if (!verdict.ok) return verdict;
		const head = await this.head(context);
		if (head.seq !== verdict.head.seq || head.hash !== verdict.head.hash) {
			return {
				...verdict,
				ok: false,
				brokenAt: verdict.head.seq + 1,
				problem: `the trail ends at event ${verdict.head.seq}, and the agent recorded ${head.seq} events`,
			};
		}
		return verdict;
	}

	private async *all(context: Context): AsyncGenerator<AuditEvent> {
		const id = (await this.harness.snapshot(AuditDoc, context))?.conversation;
		if (id === undefined) return;
		const conversation = await this.harness.conversation(id as unknown as ConversationId, context);
		if (conversation === undefined) return;
		let cursor: Parameters<Conversation["entries"]>[2];
		do {
			const page = await conversation.entries({ order: "ascending" }, PAGE, cursor, context);
			for (const entry of page.items) {
				if (entry.kind === AUDIT_ENTRY) yield entry.data as unknown as AuditEvent;
			}
			cursor = page.next;
		} while (cursor !== undefined);
	}
}

/** A caller's own name for whom it acts, as it may be recorded: one line of at most 200 printable characters. */
export function cleanActor(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	// Control characters become spaces: the value is recorded as one line.
	const text = Array.from(value, (char) => ((char.codePointAt(0) ?? 0) < 32 || char === "\u007f" ? " " : char))
		.join("")
		.trim()
		.slice(0, 200);
	return text === "" ? undefined : text;
}
