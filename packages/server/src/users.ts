// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The people an agent serves. Each user has a role (owner, member or guest) and the addresses that identify them on
// each channel: email addresses, Telegram user IDs, an API token. Each user talks to the agent in a conversation of
// their own, so users see neither each other's messages nor each other's context; what the agent knows (notes, skills,
// the daily log) is shared. The first owner keeps the agent's root conversation, where routines run. See "Users and
// roles" in docs/PROGRAMMERS_MANUAL.md.
import { createHash, timingSafeEqual } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	defineDoc,
	defineExtension,
	type Extension,
	GenerationTask,
	type HookApi,
	hook,
	type SubmissionId,
	ToolTask,
	type Tx,
} from "@earendil-works/pi-durable";
import { agentChoices } from "@gbot/sdk";
import type { AgentHost } from "./agent-host.ts";
import { HelpersDoc } from "./helpers.ts";
import type { UserConversation } from "./rollouts.ts";
import type { InboundMessage, MessageRouter, MessageStatus, ObservedMessage, Router, RouterEvent } from "./router.ts";
import { dayOf } from "./usage.ts";

/**
 * `owner`: everything, and answers approvals. `member`: talks to the agent and uses its tools but `schedule`; risky
 * calls wait for an owner. `guest`: talks only; no shell, files, computer, MCP or email tools.
 */
export type Role = "owner" | "member" | "guest";

export const ROLES: readonly Role[] = Object.freeze(["owner", "member", "guest"]);

/** Tools by name: `allow` keeps only these (plus what the role always has), `deny` takes these away. */
export interface ToolPolicy {
	readonly allow?: readonly string[];
	readonly deny?: readonly string[];
}

/** One user, by the name the config gives them. */
export interface UserSettings {
	/** Default `member`. */
	readonly role?: Role;
	/** The addresses their emails come from. */
	readonly email?: readonly string[];
	/** Their Telegram user IDs, as numbers. */
	readonly telegram?: readonly number[];
	/** Their API token, read from the environment: they send it as `Authorization: Bearer <token>`. */
	readonly token?: string;
	/** Changes to what their role may use. */
	readonly tools?: ToolPolicy;
	/** Their own daily limit, in US dollars, over the model requests of their conversation and its helpers. */
	readonly budget?: { readonly dailyUsd: number };
}

/** The SHA-256 of an API token, in hex: what gbot keeps of a token. */
export function tokenHash(token: string): string {
	return hashToken(token);
}

export type UsersSettings = Readonly<Record<string, UserSettings>>;

/** What a guest may call, unless `roles.guest` or the user's own `tools` say otherwise. */
export const GUEST_TOOLS: readonly string[] = Object.freeze([
	"send_to_user",
	"memory_search",
	"note_read",
	"skill_load",
]);

/** What only owners may call by default: routines run in the first owner's conversation. */
export const OWNER_TOOLS: readonly string[] = Object.freeze(["schedule"]);

/** A user as gbot resolved them. */
export interface User {
	readonly name: string;
	readonly role: Role;
	readonly email: readonly string[];
	readonly telegram: readonly number[];
	readonly tokenHash?: string;
	readonly tools?: ToolPolicy;
	readonly budget?: { readonly dailyUsd: number };
	/** `api` for a user made while the server runs, with `PUT /v1/users/<name>`; absent for one the config lists. */
	readonly source?: "api";
	/** When a user made while the server runs was made, as an ISO time. */
	readonly created?: string;
}

/** At most 27 characters, so that the Linux account `gbot-<name>` fits in 32. */
const NAME = /^[a-z][a-z0-9-]{0,26}$/;

/** The name gbot gives the one owner of a config without `users`. */
export const DEFAULT_OWNER = "owner";

/** Reject a `users` map that would not work, with a message naming the field. */
export function validateUsers(users: UsersSettings, roles: RolesSettings | undefined, where: string): void {
	if (users === null || typeof users !== "object") throw new TypeError(`${where}: \`users\` must be an object`);
	const entries = Object.entries(users);
	if (entries.length === 0) throw new TypeError(`${where}: \`users\` must list at least one user`);
	if (!entries.some(([, user]) => (user?.role ?? "member") === "owner")) {
		throw new TypeError(`${where}: \`users\` needs at least one owner (role: "owner")`);
	}
	const emails = new Map<string, string>();
	const ids = new Map<number, string>();
	const tokens = new Map<string, string>();
	for (const [name, user] of entries) {
		const at = `${where}: users.${name}`;
		validateUser(name, user, at);
		for (const address of user.email ?? []) {
			const key = normalEmail(address);
			if (!key.includes("@")) throw new TypeError(`${at}.email: ${address} is not an email address`);
			const other = emails.get(key);
			if (other !== undefined) throw new TypeError(`${at}.email: ${address} is also ${other}'s`);
			emails.set(key, name);
		}
		for (const id of user.telegram ?? []) {
			if (!Number.isSafeInteger(id)) throw new TypeError(`${at}.telegram: Telegram user IDs are numbers`);
			const other = ids.get(id);
			if (other !== undefined) throw new TypeError(`${at}.telegram: ${id} is also ${other}'s`);
			ids.set(id, name);
		}
		if (user.token !== undefined) {
			const other = tokens.get(user.token);
			if (other !== undefined) throw new TypeError(`${at}.token is also ${other}'s`);
			tokens.set(user.token, name);
		}
	}
	for (const [role, settings] of Object.entries(roles ?? {})) {
		if (!ROLES.includes(role as Role)) throw new TypeError(`${where}: roles.${role} is not a role`);
		validatePolicy(settings?.tools, `${where}: roles.${role}.tools`);
	}
}

/** Reject one user's settings that would not work on their own, with a message that starts with `at`. */
export function validateUser(name: string, user: UserSettings, at: string): void {
	if (!NAME.test(name)) throw new TypeError(`${at}: a user's name is lower case letters, digits and dashes`);
	if (user === null || typeof user !== "object" || Array.isArray(user)) throw new TypeError(`${at} must be an object`);
	if (user.role !== undefined && !ROLES.includes(user.role)) {
		throw new TypeError(`${at}.role must be owner, member or guest`);
	}
	if (user.token !== undefined && (typeof user.token !== "string" || user.token.length < 16)) {
		throw new TypeError(`${at}.token must be at least 16 characters: is its environment variable set?`);
	}
	validatePolicy(user.tools, `${at}.tools`);
	const usd = user.budget?.dailyUsd;
	if (user.budget !== undefined && !(typeof usd === "number" && Number.isFinite(usd) && usd > 0)) {
		throw new TypeError(`${at}.budget.dailyUsd must be a positive number of dollars`);
	}
}

function validatePolicy(policy: ToolPolicy | undefined, where: string): void {
	if (policy === undefined) return;
	if (policy === null || typeof policy !== "object") throw new TypeError(`${where} must be an object`);
	for (const field of ["allow", "deny"] as const) {
		const names = policy[field];
		if (names !== undefined && (!Array.isArray(names) || names.some((name) => typeof name !== "string"))) {
			throw new TypeError(`${where}.${field} must list tool names`);
		}
	}
}

/** Changes to what each role may use, for every user with that role. */
export type RolesSettings = Readonly<Partial<Record<Role, { readonly tools?: ToolPolicy }>>>;

function normalEmail(address: string): string {
	const match = /<([^>]+)>/.exec(address);
	return (match?.[1] ?? address).trim().toLowerCase();
}

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/**
 * The users of one agent, looked up by name, email address, Telegram ID or API token: those the config lists, and
 * those made while the server runs (`put()`), which `RuntimeUsers` keeps in the agent's storage.
 */
export class Users {
	private all: User[];
	/** The first owner: the agent's root conversation is theirs, and routines run there. */
	readonly primary: User;
	private readonly roles: RolesSettings;

	get list(): readonly User[] {
		return this.all;
	}

	/** Add a user, or replace the one of that name. */
	put(user: User): void {
		const at = this.all.findIndex((each) => each.name === user.name);
		if (at < 0) this.all = [...this.all, user];
		else this.all = this.all.map((each, index) => (index === at ? user : each));
	}

	/** Take a user out. */
	drop(name: string): void {
		this.all = this.all.filter((each) => each.name !== name);
	}

	constructor(settings: UsersSettings, roles: RolesSettings = {}) {
		this.roles = roles;
		this.all = Object.entries(settings).map(([name, user]) => ({
			name,
			role: user.role ?? "member",
			email: (user.email ?? []).map(normalEmail),
			telegram: [...(user.telegram ?? [])],
			...(user.token === undefined ? {} : { tokenHash: hashToken(user.token) }),
			...(user.tools === undefined ? {} : { tools: user.tools }),
			...(user.budget === undefined ? {} : { budget: user.budget }),
		}));
		const primary = this.list.find((user) => user.role === "owner");
		if (primary === undefined) throw new Error("users: at least one user must be an owner");
		this.primary = primary;
	}

	/** One owner, from the `owners` of the email and Telegram channels: a config without `users`. */
	static single(owner: { readonly email?: readonly string[]; readonly telegram?: readonly number[] }): Users {
		return new Users({ [DEFAULT_OWNER]: { role: "owner", email: owner.email, telegram: owner.telegram } });
	}

	get(name: string): User | undefined {
		return this.list.find((user) => user.name === name);
	}

	byEmail(address: string): User | undefined {
		const key = normalEmail(address);
		return this.list.find((user) => user.email.includes(key));
	}

	byTelegram(id: number): User | undefined {
		return this.list.find((user) => user.telegram.includes(id));
	}

	/** The user whose API token this is, compared in constant time. */
	byToken(token: string): User | undefined {
		const given = Buffer.from(hashToken(token), "hex");
		return this.list.find(
			(user) => user.tokenHash !== undefined && timingSafeEqual(Buffer.from(user.tokenHash, "hex"), given),
		);
	}

	get owners(): readonly User[] {
		return this.list.filter((user) => user.role === "owner");
	}

	/**
	 * Whether `user` may call the tool `name`: owners may call every tool, members every tool but `OWNER_TOOLS`, and
	 * guests only `GUEST_TOOLS`; then `roles.<role>.tools` and the user's own `tools` change that, each `allow` replacing the list and each `deny`
	 * taking tools away.
	 */
	may(user: User, name: string): boolean {
		let allowed =
			user.role === "owner" || (user.role === "member" ? !OWNER_TOOLS.includes(name) : GUEST_TOOLS.includes(name));
		for (const policy of [this.roles[user.role]?.tools, user.tools]) {
			if (policy?.allow !== undefined) allowed = policy.allow.includes(name);
			if (policy?.deny?.includes(name)) allowed = false;
		}
		return allowed;
	}
}

type UsersStore = {
	/** Each user's conversation, by name; the primary owner's is the root and is not listed. */
	conversations: Record<string, number>;
	/** Dollars each user spent, by day (`YYYY-MM-DD`) and name; the last week is kept. */
	spent?: Record<string, Record<string, number>>;
	/**
	 * Conversations that are being erased, by the user they were: no longer anyone's, and still in storage. An erasure
	 * that a crash cut off is finished at the next start. See `Erasure`.
	 */
	erasing?: Record<string, number[]>;
};

/** A user made while the server runs, as the agent's storage keeps it. The token is kept as its hash only. */
export type StoredUser = {
	role: "member" | "guest";
	tokenHash?: string;
	tools?: { allow?: string[]; deny?: string[] };
	budget?: { dailyUsd: number };
	/** ISO times. */
	created: string;
	changed?: string;
};

/** The users made while the server runs, by name. Their conversations are in `UsersDoc`, like everyone's. */
export const RuntimeUsersDoc = defineDoc<{ users: Record<string, StoredUser> }>({
	kind: "gbot.users.runtime",
	version: 1,
	scope: "session",
	initial: () => ({ users: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
});

/** A stored user as gbot resolves them. */
export function storedUser(name: string, stored: StoredUser): User {
	return {
		name,
		role: stored.role,
		email: [],
		telegram: [],
		...(stored.tokenHash === undefined ? {} : { tokenHash: stored.tokenHash }),
		...(stored.tools === undefined ? {} : { tools: stored.tools }),
		...(stored.budget === undefined ? {} : { budget: stored.budget }),
		source: "api",
		created: stored.created,
	};
}

export const UsersDoc = defineDoc<UsersStore>({
	kind: "gbot.users",
	version: 1,
	scope: "session",
	initial: () => ({ conversations: {}, spent: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 20,
});

/**
 * Each user's conversation with the agent: the root for the primary owner, a conversation of their own for everyone
 * else, created at the first start that lists them and kept in step with their role's tools at every start. Pass
 * `extension` to the agent: it refuses a call to a tool the conversation's user may not use, whatever the model asks.
 */
export class UserConversations {
	readonly users: Users;
	readonly extension: Extension;
	private readonly byConversation = new Map<ConversationId, User>();
	private readonly conversations = new Map<string, Conversation>();
	private host: AgentHost | undefined;
	private readonly now: () => number;
	private spentToday: { day: string; users: Map<string, number> } = { day: "", users: new Map() };
	/** Helpers' conversations, to the user who started each. */
	private readonly helpers = new Map<ConversationId, User>();
	/** Users whose conversation is being erased now: their messages are refused meanwhile. */
	private readonly blocked = new Set<string>();
	/** Settles when `attach()` has; a run resumed before that waits, so no call slips past its user's role. */
	private readonly attached: Promise<void>;
	private settleAttached!: (error?: unknown) => void;

	constructor(users: Users, options: { readonly now?: () => number } = {}) {
		this.users = users;
		this.now = options.now ?? Date.now;
		this.attached = new Promise<void>((resolve, reject) => {
			this.settleAttached = (error) => (error === undefined ? resolve() : reject(error));
		});
		this.attached.catch(() => undefined);
		this.extension = defineExtension({
			name: "gbot.users",
			hooks: [
				hook(GenerationTask, {
					// What each response cost, to the user whose conversation (or helper) made it.
					afterResponse: async (message, api) => {
						const cost = message.usage?.cost?.total ?? 0;
						if (cost <= 0) return;
						const user =
							this.byConversation.get(api.conversationId) ?? (await this.helperUser(api.conversationId, api));
						if (user !== undefined) await this.record(user, cost);
					},
				}),
				hook(ToolTask, {
					beforeTool: async (call, api) => {
						try {
							await this.attached;
						} catch {
							return { block: "The agent's users could not be loaded." };
						}
						// A helper's calls count as the calls of the user who started it.
						const user =
							this.byConversation.get(api.conversationId) ?? (await this.helperUser(api.conversationId, api));
						if (user === undefined || this.users.may(user, call.name)) return undefined;
						return { block: `${call.name} is not available to ${user.name} (${user.role}).` };
					},
				}),
			],
		});
	}

	/** Find or create every user's conversation, and give each the tools its user may use. */
	async attach(host: AgentHost, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		try {
			await this.open(host, context);
			this.settleAttached();
		} catch (error) {
			this.settleAttached(error);
			throw error;
		}
	}

	private async open(host: AgentHost, context: Context): Promise<void> {
		this.host = host;
		const stored = await host.harness.snapshot(UsersDoc, context);
		const known = stored?.conversations ?? {};
		const day = dayOf(this.now());
		this.spentToday = { day, users: new Map(Object.entries(stored?.spent?.[day] ?? {})) };
		const primary = this.users.primary;
		// The users made while an earlier process ran. A name the config lists now is the config's.
		const runtime = (await host.harness.snapshot(RuntimeUsersDoc, context))?.users ?? {};
		const taken = Object.keys(runtime).filter((name) => this.users.get(name) !== undefined);
		if (taken.length > 0) {
			await host.root.commit(async (tx) => {
				const doc = await tx.doc(RuntimeUsersDoc);
				for (const name of taken) {
					delete doc.users[name];
					await host.audit.record(tx, {
						type: "user.changed",
						actor: "config",
						data: { user: name, source: "config", role: this.users.get(name)?.role ?? "member" },
					});
				}
			}, context);
		}
		for (const [name, stored] of Object.entries(runtime)) {
			if (!taken.includes(name)) this.users.put(storedUser(name, stored));
		}
		for (const user of [primary, ...this.users.list.filter((other) => other !== primary)]) {
			let conversation: Conversation | undefined;
			if (user === primary) conversation = host.root;
			else {
				const id = known[user.name];
				conversation =
					id === undefined ? undefined : await host.harness.conversation(id as unknown as ConversationId, context);
				if (conversation === undefined) {
					conversation = await host.harness.createConversation(
						{ ownership: { kind: "ownerless" }, agent: agentChoices(host.agent) },
						context,
					);
					const created = conversation.id;
					await host.root.commit(async (tx) => {
						const doc = await tx.doc(UsersDoc);
						doc.conversations[user.name] = created as unknown as number;
					}, context);
				}
			}
			await this.adopt(host, user, conversation, context);
		}
	}

	/** Give a conversation the tools its user may use, and count it as that user's. */
	private async adopt(host: AgentHost, user: User, conversation: Conversation, context: Context): Promise<void> {
		// Start from all of the agent's tools, so a role that gained tools since the last start gets them.
		await conversation.configure({ ...agentChoices(host.agent), tools: null }, context);
		const offered = (await conversation.agent(context)).tools;
		const denied = offered.filter((tool) => !this.users.may(user, tool.name));
		if (denied.length > 0) await conversation.configure({ tools: { remove: denied } }, context);
		host.addMain(conversation);
		await host.trackSampling(conversation, context);
		this.byConversation.set(conversation.id, user);
		this.conversations.set(user.name, conversation);
	}

	/**
	 * Count one more conversation as the first owner's, such as a chat of theirs beside the root: it gets the tools they
	 * may use, and what it spends is theirs. Their own conversation stays the root.
	 */
	async shareWithOwner(conversation: Conversation, context: Context = BACKGROUND_CONTEXT): Promise<void> {
		const host = this.host;
		if (host === undefined) throw new Error("users: attach() the host first");
		const owner = this.users.primary;
		const offered = (await conversation.agent(context)).tools;
		const denied = offered.filter((tool) => !this.users.may(owner, tool.name));
		if (denied.length > 0) await conversation.configure({ tools: { remove: denied } }, context);
		this.byConversation.set(conversation.id, owner);
	}

	/**
	 * Make a user while the server runs: a conversation of their own, and their settings in the agent's storage, in
	 * one commit. `also` writes more in that commit, such as an audit event.
	 */
	async create(
		name: string,
		stored: StoredUser,
		context: Context = BACKGROUND_CONTEXT,
		also?: (tx: Tx, conversation: Conversation) => Promise<unknown>,
	): Promise<Conversation> {
		const host = this.host;
		if (host === undefined) throw new Error("users: attach() the host first");
		if (this.users.get(name) !== undefined) throw new Error(`there is a user ${name} already`);
		const conversation = await host.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: agentChoices(host.agent) },
			context,
		);
		await host.root.commit(async (tx) => {
			(await tx.doc(RuntimeUsersDoc)).users[name] = stored;
			(await tx.doc(UsersDoc)).conversations[name] = conversation.id as unknown as number;
			await also?.(tx, conversation);
		}, context);
		const user = storedUser(name, stored);
		this.users.put(user);
		await this.adopt(host, user, conversation, context);
		return conversation;
	}

	/** Change the settings of a user made while the server runs, and give their conversation the tools they may use now. */
	async change(
		name: string,
		stored: StoredUser,
		context: Context = BACKGROUND_CONTEXT,
		also?: (tx: Tx) => Promise<unknown>,
	): Promise<void> {
		const host = this.host;
		if (host === undefined) throw new Error("users: attach() the host first");
		const old = this.users.get(name);
		if (old?.source !== "api") throw new Error(`no user ${name} made with the API`);
		await host.root.commit(async (tx) => {
			(await tx.doc(RuntimeUsersDoc)).users[name] = stored;
			await also?.(tx);
		}, context);
		const user = storedUser(name, stored);
		this.users.put(user);
		for (const [helper, owner] of this.helpers) if (owner === old) this.helpers.set(helper, user);
		await this.adopt(host, user, this.conversation(name), context);
	}

	/**
	 * Take out a user made while the server runs. Their conversation is no longer anyone's and is recorded as
	 * `erasing` in the same commit, for `Erasure` to remove from storage. Returns that conversation.
	 */
	async remove(
		name: string,
		context: Context = BACKGROUND_CONTEXT,
		also?: (tx: Tx, old: Conversation) => Promise<unknown>,
	): Promise<Conversation> {
		const host = this.host;
		if (host === undefined) throw new Error("users: attach() the host first");
		const user = this.users.get(name);
		if (user?.source !== "api") throw new Error(`no user ${name} made with the API`);
		const old = this.conversation(name);
		await host.root.commit(async (tx) => {
			delete (await tx.doc(RuntimeUsersDoc)).users[name];
			const doc = await tx.doc(UsersDoc);
			delete doc.conversations[name];
			doc.erasing = { ...doc.erasing, [name]: [...(doc.erasing?.[name] ?? []), old.id as unknown as number] };
			await also?.(tx, old);
		}, context);
		this.users.drop(name);
		this.byConversation.delete(old.id);
		this.conversations.delete(name);
		host.removeMain(old.id);
		for (const [helper, owner] of this.helpers) if (owner === user) this.helpers.delete(helper);
		return old;
	}

	/** Refuse a user's messages, or take them again: for the moment their conversation is being erased. */
	block(user: string, blocked: boolean): void {
		if (blocked) this.blocked.add(user);
		else this.blocked.delete(user);
	}

	/**
	 * Give a user a new, empty conversation and stop counting the old one as theirs. The old conversation's ID is
	 * recorded as `erasing` in the same commit, so whoever replaces it can still find and remove it after a crash.
	 * The first owner's conversation is the agent's root and cannot be replaced.
	 */
	async replace(
		name: string,
		context: Context = BACKGROUND_CONTEXT,
		/** More to write in the commit that makes the new conversation the user's, such as an audit event. */
		also?: (tx: Tx, old: Conversation) => Promise<unknown>,
	): Promise<{ old: Conversation; fresh: Conversation }> {
		const host = this.host;
		const user = this.users.get(name);
		if (host === undefined) throw new Error("users: attach() the host first");
		if (user === undefined) throw new Error(`no user ${name}`);
		if (user === this.users.primary)
			throw new Error(`${name} is the first owner: their conversation is the agent's root`);
		const old = this.conversation(name);
		const fresh = await host.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: agentChoices(host.agent) },
			context,
		);
		await host.root.commit(async (tx) => {
			const doc = await tx.doc(UsersDoc);
			doc.conversations[name] = fresh.id as unknown as number;
			doc.erasing = { ...doc.erasing, [name]: [...(doc.erasing?.[name] ?? []), old.id as unknown as number] };
			await also?.(tx, old);
		}, context);
		this.byConversation.delete(old.id);
		host.removeMain(old.id);
		for (const [helper, owner] of this.helpers) if (owner === user) this.helpers.delete(helper);
		await this.adopt(host, user, fresh, context);
		return { old, fresh };
	}

	/** The conversations recorded as being erased, by the user they were. */
	async erasing(context: Context = BACKGROUND_CONTEXT): Promise<Record<string, number[]>> {
		const host = this.host;
		if (host === undefined) throw new Error("users: attach() the host first");
		return { ...(await host.harness.snapshot(UsersDoc, context))?.erasing };
	}

	/** Record that these conversations are gone from storage. */
	async erased(
		name: string,
		ids: readonly number[],
		context: Context = BACKGROUND_CONTEXT,
		/** More to write in the same commit, such as an audit event. */
		also?: (tx: Tx) => Promise<unknown>,
	): Promise<void> {
		const host = this.host;
		if (host === undefined) throw new Error("users: attach() the host first");
		await host.root.commit(async (tx) => {
			const doc = await tx.doc(UsersDoc);
			const left = (doc.erasing?.[name] ?? []).filter((id) => !ids.includes(id));
			const rest = Object.fromEntries(Object.entries(doc.erasing ?? {}).filter(([user]) => user !== name));
			doc.erasing = left.length === 0 ? rest : { ...rest, [name]: left };
			await also?.(tx);
		}, context);
	}

	/** Add to what a user spent today, such as a request made for them outside their turns. */
	async charge(user: User | string, usd: number): Promise<void> {
		const known = typeof user === "string" ? this.users.get(user) : user;
		if (known === undefined) throw new Error(`no user ${String(user)}`);
		await this.record(known, usd);
	}

	private async record(user: User, usd: number): Promise<void> {
		const day = dayOf(this.now());
		const today = this.spentToday.day === day ? this.spentToday : { day, users: new Map<string, number>() };
		this.spentToday = today;
		today.users.set(user.name, (today.users.get(user.name) ?? 0) + usd);
		const host = this.host;
		if (host === undefined) return;
		await host.root.commit(async (tx) => {
			const doc = await tx.doc(UsersDoc);
			const kept = Object.entries(doc.spent ?? {})
				.sort(([a], [b]) => a.localeCompare(b))
				.slice(-6)
				.filter(([other]) => other !== day);
			doc.spent = {
				...Object.fromEntries(kept),
				[day]: { ...doc.spent?.[day], [user.name]: (doc.spent?.[day]?.[user.name] ?? 0) + usd },
			};
		}, BACKGROUND_CONTEXT);
	}

	/** Dollars a user spent today. */
	spent(user: string): number {
		return this.spentToday.day === dayOf(this.now()) ? (this.spentToday.users.get(user) ?? 0) : 0;
	}

	/** Why a user's messages are refused now: their conversation is being erased, or their daily budget is used up. */
	refusal(user: string): string | undefined {
		if (this.blocked.has(user)) return `${user}'s conversation is being erased; send the message again in a moment`;
		const limit = this.users.get(user)?.budget?.dailyUsd;
		if (limit === undefined || this.spent(user) < limit) return undefined;
		return `${user}'s daily budget of $${limit.toFixed(2)} is used up; ask again tomorrow`;
	}

	/** The user whose conversation started the helper with this conversation, if any. */
	private async helperUser(id: ConversationId, api: Pick<HookApi, "snapshot">): Promise<User | undefined> {
		const known = this.helpers.get(id);
		if (known !== undefined) return known;
		for (const [conversation, user] of this.byConversation) {
			const state = await api.snapshot(HelpersDoc, conversation, BACKGROUND_CONTEXT);
			if (Object.values(state?.helpers ?? {}).some((helper) => helper.conversationId === id)) {
				this.helpers.set(id, user);
				return user;
			}
		}
		return undefined;
	}

	/**
	 * Whose conversation this is, a helper's included, once the users are attached: `read` is where to look for the
	 * helpers each user's conversation started, such as an `EnvTarget`'s. `undefined` for another task's conversation.
	 */
	async ownerOf(conversationId: ConversationId, read: Pick<HookApi, "snapshot">): Promise<User | undefined> {
		await this.attached;
		return this.byConversation.get(conversationId) ?? (await this.helperUser(conversationId, read));
	}

	/** A user's conversation, once attached. */
	conversation(user: string): Conversation {
		const conversation = this.conversations.get(user);
		if (conversation === undefined) throw new Error(`no conversation for user ${user}`);
		return conversation;
	}

	/** Whose conversation this is: a user's, or `undefined` for one of a helper or another task. */
	userOf(conversationId: ConversationId): User | undefined {
		return this.byConversation.get(conversationId);
	}

	/** Every user's conversation, the first owner's (the root) first. */
	get list(): UserConversation[] {
		return [...this.conversations].map(([user, conversation]) => ({ user, conversation }));
	}

	/** The name of the user a conversation, or a helper's conversation seen by the tool hook, belongs to. */
	userName(conversationId: unknown): string | undefined {
		const id = conversationId as ConversationId;
		return (this.byConversation.get(id) ?? this.helpers.get(id))?.name;
	}

	/** The user of a conversation other than the first owner's: for `Memory.useUsers()`. */
	otherUser(conversationId: unknown): string | undefined {
		const user = this.byConversation.get(conversationId as ConversationId);
		return user === undefined || user === this.users.primary ? undefined : user.name;
	}

	/** Every user's conversation ID. */
	get ids(): readonly ConversationId[] {
		return [...this.byConversation.keys()];
	}
}

/**
 * The agent's router for all its users: each user's messages go to their own conversation through a `Router` of its
 * own, and what the routers say carries the user it is for.
 */
export class UserRouters implements MessageRouter {
	readonly users: Users;
	private readonly routers = new Map<string, Router>();
	private readonly owners = new Map<string, string>();
	/** Who listens, and where each one's subscription to each user's router is stopped. */
	private readonly listeners = new Set<{
		readonly attach: (user: string, router: Router) => () => void;
		readonly stops: Map<string, () => void>;
	}>();

	constructor(users: Users, routers: ReadonlyMap<string, Router>) {
		this.users = users;
		for (const [name, router] of routers) this.routers.set(name, router);
	}

	/** Take in the router of a user made while the server runs: whoever listens hears it too. */
	add(user: string, router: Router): void {
		this.routers.set(user, router);
		for (const listener of this.listeners) listener.stops.set(user, listener.attach(user, router));
	}

	/** Close and drop the router of a user who was removed. */
	async remove(user: string): Promise<void> {
		const router = this.routers.get(user);
		if (router === undefined) return;
		this.routers.delete(user);
		for (const listener of this.listeners) {
			listener.stops.get(user)?.();
			listener.stops.delete(user);
		}
		this.forget(user);
		await router.close();
	}

	private listen(attach: (user: string, router: Router) => () => void): () => void {
		const listener = { attach, stops: new Map<string, () => void>() };
		for (const [user, router] of this.routers) listener.stops.set(user, attach(user, router));
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
			for (const stop of listener.stops.values()) stop();
		};
	}

	/** The router of one user. */
	router(user: string = this.users.primary.name): Router {
		const router = this.routers.get(user);
		if (router === undefined) throw new Error(`no user ${user}`);
		return router;
	}

	accept(message: InboundMessage): string {
		const user = message.user ?? this.users.primary.name;
		const id = this.router(user).accept(message);
		this.owners.set(id, user);
		if (this.owners.size > 5000) this.owners.delete(this.owners.keys().next().value as string);
		return id;
	}

	/** Forget whose the messages of one user were, such as after their conversation was erased. */
	forget(user: string): void {
		for (const [id, owner] of this.owners) if (owner === user) this.owners.delete(id);
	}

	private of(id: string): Router | undefined {
		const user = this.owners.get(id);
		return user === undefined ? undefined : this.routers.get(user);
	}

	status(id: string): MessageStatus | undefined {
		return this.of(id)?.status(id);
	}

	async stored(id: string): Promise<MessageStatus | undefined> {
		return this.of(id)?.stored(id);
	}

	async logged(id: string): Promise<MessageStatus | undefined> {
		return this.of(id)?.logged(id);
	}

	async restore(): Promise<void> {
		await Promise.all([...this.routers.values()].map((router) => router.restore()));
		for (const [user, router] of this.routers) for (const id of router.ids()) this.owners.set(id, user);
	}

	submission(id: string): SubmissionId | undefined {
		return this.of(id)?.submission(id);
	}

	async wait(id: string): Promise<MessageStatus | undefined> {
		return this.of(id)?.wait(id);
	}

	/** Who sent a message this router took in. */
	userOf(id: string): string | undefined {
		return this.owners.get(id);
	}

	subscribe(listener: (event: RouterEvent) => void): () => void {
		return this.listen((user, router) => router.subscribe((event) => listener({ ...event, user })));
	}

	observe(observer: (message: ObservedMessage) => void): () => void {
		return this.listen((user, router) => router.observe((message) => observer({ ...message, user })));
	}

	async close(): Promise<void> {
		await Promise.all([...this.routers.values()].map((router) => router.close()));
	}
}
