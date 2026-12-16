// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { accountOf, type UserConversations, userComputers } from "../src/index.ts";

const ann = { name: "ann" };
const marco = { name: "marco" };
const users = {
	users: { primary: marco },
	ownerOf: async (id: ConversationId) =>
		({ "1": marco, "2": ann, "3": ann })[String(id) as "1" | "2" | "3"] as typeof ann | undefined,
} as unknown as UserConversations;
const target = (id: number) => ({ conversationId: id as unknown as ConversationId, read: {} }) as never;
const context = {} as never;

function computer(accounts = true) {
	const seen: string[] = [];
	const env = async () => {
		seen.push("own");
		return {} as never;
	};
	if (accounts) {
		Object.assign(env, {
			forAccount: (account: string) => async () => {
				seen.push(account);
				return {} as never;
			},
		});
	}
	return { env, seen };
}

describe("userComputers", () => {
	it("gives each user other than the first owner a Linux account of their own", async () => {
		const { env, seen } = computer();
		const perUser = userComputers({ users, computer: env, perUser: "account" });
		await perUser(target(1), context);
		await perUser(target(2), context);
		await perUser(target(3), context); // Ann's helper.
		await perUser(target(9), context); // A routine's task.
		expect(seen).toEqual(["own", "gbot-ann", "gbot-ann", "own"]);
		expect(accountOf("ann")).toBe("gbot-ann");
	});

	it("builds a machine for each user once, with vm", async () => {
		const { env, seen } = computer(false);
		const built: string[] = [];
		const perUser = userComputers({
			users,
			computer: env,
			perUser: "vm",
			build: (user) => {
				built.push(user);
				return async () => {
					seen.push(`vm:${user}`);
					return {} as never;
				};
			},
		});
		await perUser(target(2), context);
		await perUser(target(3), context);
		await perUser(target(1), context);
		expect(built).toEqual(["ann"]);
		expect(seen).toEqual(["vm:ann", "vm:ann", "own"]);
	});

	it("shares the computer with shared, and refuses accounts on a computer without them", () => {
		const { env } = computer(false);
		expect(userComputers({ users, computer: env, perUser: "shared" })).toBe(env);
		expect(() => userComputers({ users, computer: env, perUser: "account" })).toThrow("one account");
	});
});
