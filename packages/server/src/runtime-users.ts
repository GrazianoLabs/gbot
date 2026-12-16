// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Users made while the server runs. The config file lists the people an agent serves from the start; an application
// in front of the agent, such as a help desk with a conversation for each customer, makes and removes users as its
// customers come and go. Each such user has a role (member or guest), a conversation of their own, and optionally a
// token, a tool policy and a daily budget, all kept in the agent's storage, so they are there again after a restart.
// Every change is an event in the audit trail. See "Users at run time" in docs/PROGRAMMERS_MANUAL.md.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { AgentHost } from "./agent-host.ts";
import type { AuditActor } from "./audit.ts";
import { type Erasure, type ErasureReport, UnknownUser } from "./erasure.ts";
import type { Router } from "./router.ts";
import {
	type Role,
	type StoredUser,
	type ToolPolicy,
	tokenHash,
	type User,
	type UserConversations,
	type UserRouters,
	validateUser,
} from "./users.ts";

/** What `PUT /v1/users/<name>` takes. For a user there already, a field left out keeps its value and `null` removes it. */
export interface RuntimeUserChange {
	/** `member` or `guest`. Default `guest` for a new user. Owners are the config file's. */
	readonly role?: "member" | "guest";
	/** Their API token, at least 16 characters. gbot keeps its SHA-256 only. */
	readonly token?: string | null;
	/** Changes to what their role may use. */
	readonly tools?: ToolPolicy | null;
	/** Their own daily limit, in US dollars. */
	readonly budget?: { readonly dailyUsd: number } | null;
}

/** A user as the API shows them. Never their token. */
export interface UserInfo {
	readonly name: string;
	readonly role: Role;
	/** `config`: listed in the config file. `api`: made while the server runs. */
	readonly source: "config" | "api";
	/** Whether they have an API token of their own. */
	readonly token: boolean;
	readonly email: readonly string[];
	readonly telegram: readonly number[];
	readonly tools?: ToolPolicy;
	readonly budget?: { readonly dailyUsd: number };
	/** Their conversation's ID. */
	readonly conversation: number;
	/** Dollars their conversation spent today. */
	readonly spentTodayUsd: number;
	/** When a user made while the server runs was made. */
	readonly created?: string;
}

/** A change to the users that cannot be made as asked: answered with `409`. */
export class UserConflict extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UserConflict";
	}
}

export interface RuntimeUsersOptions {
	readonly host: AgentHost;
	readonly users: UserConversations;
	readonly router: UserRouters;
	/** Removes a user's conversation from storage when the user is removed. */
	readonly erasure: Erasure;
	/** A router for a new user's conversation, as the server makes them for the config's users. */
	readonly newRouter: (user: string, conversation: Conversation) => Router;
	/** The most users made while the server runs. Default 10,000. */
	readonly max?: number;
	readonly now?: () => number;
	readonly onLog?: (line: string) => void;
}

const FIELDS = ["role", "token", "tools", "budget"];

/** The users of one agent as an application manages them: `GET`, `PUT` and `DELETE /v1/users/<name>`. */
export class RuntimeUsers {
	private readonly options: RuntimeUsersOptions;
	/** One change at a time. */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(options: RuntimeUsersOptions) {
		this.options = options;
	}

	/** Every user: the config's first, then those made while the server runs. */
	list(): UserInfo[] {
		return this.options.users.users.list.map((user) => this.info(user));
	}

	get(name: string): UserInfo | undefined {
		const user = this.options.users.users.get(name);
		return user === undefined ? undefined : this.info(user);
	}

	/**
	 * Make a user, or change one made earlier. Resolves once the change is stored: the user can be written to from
	 * then on. Throws a `TypeError` for settings that would not work and a `UserConflict` for a change to a user of
	 * the config file, a token someone else has, or more users than `max`.
	 */
	put(
		name: string,
		change: RuntimeUserChange = {},
		by: AuditActor = { actor: "program" },
	): Promise<{ created: boolean; user: UserInfo }> {
		return this.serial(() => this.putNow(name, change, by));
	}

	/**
	 * Remove a user made while the server runs, and erase their conversation. Resolves with what was erased, in
	 * numbers. Throws `UnknownUser`, or `ErasureRefused` for a user of the config file.
	 */
	remove(name: string, by: AuditActor = { actor: "program" }): Promise<ErasureReport> {
		return this.serial(async () => {
			if (this.options.users.users.get(name) === undefined) throw new UnknownUser(name);
			const report = await this.options.erasure.remove(name, by);
			this.options.onLog?.(`users: removed ${name}`);
			return report;
		});
	}

	private serial<T>(work: () => Promise<T>): Promise<T> {
		const next = this.queue.then(work, work);
		this.queue = next.catch(() => undefined);
		return next;
	}

	private async putNow(
		name: string,
		change: RuntimeUserChange,
		by: AuditActor,
	): Promise<{ created: boolean; user: UserInfo }> {
		const { users, host, router } = this.options;
		const at = `users.${name}`;
		if (change === null || typeof change !== "object" || Array.isArray(change)) {
			throw new TypeError(`${at} must be an object with \`role\`, \`token\`, \`tools\` or \`budget\``);
		}
		const unknown = Object.keys(change).find((field) => !FIELDS.includes(field));
		if (unknown === "email" || unknown === "telegram") {
			throw new TypeError(
				`${at}.${unknown}: a user made with the API is reached over HTTP; list ${name} in the config for ${unknown}`,
			);
		}
		if (unknown !== undefined) {
			throw new TypeError(`${at} has \`role\`, \`token\`, \`tools\` and \`budget\`, not \`${unknown}\``);
		}
		const old = users.users.get(name);
		if (old !== undefined && old.source !== "api") {
			throw new UserConflict(`${name} is a user of the config file: change them there, and restart`);
		}
		const role = change.role ?? (old?.role as StoredUser["role"] | undefined) ?? "guest";
		if (role !== "member" && role !== "guest") {
			throw new TypeError(`${at}.role must be member or guest: owners are listed in the config file`);
		}
		const token = change.token === null ? undefined : change.token;
		const tools = change.tools === undefined ? old?.tools : (change.tools ?? undefined);
		const budget = change.budget === undefined ? old?.budget : (change.budget ?? undefined);
		validateUser(name, { role, token, tools, budget }, at);
		const hash = change.token === undefined ? old?.tokenHash : token === undefined ? undefined : tokenHash(token);
		if (hash !== undefined) {
			const other = users.users.list.find((each) => each.tokenHash === hash && each.name !== name);
			if (other !== undefined) throw new UserConflict(`${at}.token is also ${other.name}'s`);
		}
		const now = new Date((this.options.now ?? Date.now)()).toISOString();
		const stored: StoredUser = {
			role,
			...(hash === undefined ? {} : { tokenHash: hash }),
			...(tools === undefined
				? {}
				: {
						tools: {
							...(tools.allow === undefined ? {} : { allow: [...tools.allow] }),
							...(tools.deny === undefined ? {} : { deny: [...tools.deny] }),
						},
					}),
			...(budget === undefined ? {} : { budget: { dailyUsd: budget.dailyUsd } }),
			created: old?.created ?? now,
			...(old === undefined ? {} : { changed: now }),
		};
		// What the trail says of a user: their settings, and whether they have a token, never the token or its hash.
		const data = {
			user: name,
			role,
			token: hash !== undefined,
			...(stored.tools === undefined ? {} : { tools: stored.tools }),
			...(stored.budget === undefined ? {} : { budget: stored.budget }),
		};
		if (old === undefined) {
			const made = users.users.list.filter((each) => each.source === "api").length;
			const max = this.options.max ?? 10_000;
			if (made >= max) throw new UserConflict(`there are ${made} users made with the API already, the most allowed`);
			const conversation = await users.create(name, stored, BACKGROUND_CONTEXT, (tx, fresh) =>
				host.audit.record(tx, { type: "user.created", ...by, data: { ...data, conversation: Number(fresh.id) } }),
			);
			router.add(name, this.options.newRouter(name, conversation));
			this.options.onLog?.(`users: made ${name} (${role})`);
			return { created: true, user: this.info(users.users.get(name) as User) };
		}
		const changed = FIELDS.filter((field) => {
			if (field === "token") return old.tokenHash !== hash;
			if (field === "role") return old.role !== role;
			return (
				JSON.stringify(old[field as "tools" | "budget"] ?? null) !==
				JSON.stringify(stored[field as "tools" | "budget"] ?? null)
			);
		});
		// A change that changes nothing is not an event.
		if (changed.length > 0) {
			await users.change(name, stored, BACKGROUND_CONTEXT, (tx) =>
				host.audit.record(tx, { type: "user.changed", ...by, data: { ...data, changed, source: "api" } }),
			);
			this.options.onLog?.(`users: changed ${name} (${changed.join(", ")})`);
		}
		return { created: false, user: this.info(users.users.get(name) as User) };
	}

	private info(user: User): UserInfo {
		const { users } = this.options;
		return {
			name: user.name,
			role: user.role,
			source: user.source ?? "config",
			token: user.tokenHash !== undefined,
			email: [...user.email],
			telegram: [...user.telegram],
			...(user.tools === undefined ? {} : { tools: user.tools }),
			...(user.budget === undefined ? {} : { budget: user.budget }),
			conversation: Number(users.conversation(user.name).id),
			spentTodayUsd: users.spent(user.name),
			...(user.created === undefined ? {} : { created: user.created }),
		};
	}
}
