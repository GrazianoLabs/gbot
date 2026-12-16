// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { HarnessOptions } from "@earendil-works/pi-durable";
import type { UserConversations } from "./users.ts";

type Env = NonNullable<HarnessOptions["env"]>;

/** Whose computer each user works on; see `AgentConfig.computerPerUser`. */
export type ComputerPerUser = "account" | "vm" | "shared";

/** The Linux account a user's tools run as with `computerPerUser: "account"`. */
export function accountOf(user: string): string {
	return `gbot-${user}`;
}

export interface UserComputersOptions {
	readonly users: UserConversations;
	/** The first owner's computer, and with `shared` everyone's. With `account`, it must have `forAccount()`. */
	readonly computer: Env;
	readonly perUser: ComputerPerUser;
	/** With `vm`: builds a user's own computer, once, at their first use. */
	readonly build?: (user: string) => Env;
}

/**
 * The agent's computer with users: each conversation, and each helper it starts, works on its user's computer. The
 * first owner's conversation and conversations of no user, such as a routine's task, work on `computer`.
 */
export function userComputers(options: UserComputersOptions): Env {
	const { users, computer, perUser } = options;
	if (perUser === "shared") return computer;
	const forAccount = (computer as { forAccount?: (account: string) => Env }).forAccount;
	if (perUser === "account" && forAccount === undefined) {
		throw new Error(
			'this computer runs everything as one account; set computerPerUser: "shared" or "vm" to give users a computer',
		);
	}
	if (perUser === "vm" && options.build === undefined) throw new Error('computerPerUser "vm" needs build()');
	const own = new Map<string, Env>();
	const of = (user: string): Env => {
		let env = own.get(user);
		if (env === undefined) {
			env =
				perUser === "account"
					? (forAccount as (account: string) => Env).call(computer, accountOf(user))
					: (options.build as (user: string) => Env)(user);
			own.set(user, env);
		}
		return env;
	};
	return async (target, context) => {
		const user = await users.ownerOf(target.conversationId, target.read);
		if (user === undefined || user === users.users.primary) return computer(target, context);
		return of(user.name)(target, context);
	};
}
