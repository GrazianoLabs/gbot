// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Gbot, OAuthStore, resolveConfig, startGbot } from "../src/index.ts";
import { type OAuthMcpServer, startOAuthMcpServer } from "./fixtures/oauth-mcp-server.ts";

const agent = defineAgent({ name: "acct", model: { provider: "faux", modelId: "faux-1" } });
const KEY = "0123456789abcdef0123456789abcdef-test";
const MARCO = "marco-token-0123456789";
const ANN = "ann-token-0123456789ab";

/** A model that calls whoami for each message and answers with what it said. */
function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	type Message = { role: string; content: unknown };
	const respond = (context: { messages: unknown[] }) => {
		const last = (context.messages as Message[]).findLast((message) => message.role !== "system") as Message;
		if (last.role !== "toolResult") {
			return fauxAssistantMessage(fauxToolCall("mcp__accounts__whoami", {}), { stopReason: "toolUse" });
		}
		return fauxAssistantMessage((last.content as { text?: string }[]).map((block) => block.text ?? "").join(""));
	};
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([respond]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const models = createModels();
	models.setProvider(provider as never);
	return models;
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

/** Play the browser: open the sign-in link as `account`, follow the redirect back to gbot, return gbot's page. */
async function signIn(link: string, account: string): Promise<string> {
	const authorize = await fetch(`${link}&as=${account}`, { redirect: "manual" });
	const back = authorize.headers.get("location") as string;
	return (await fetch(back)).text();
}

describe("OAuth sign-in for MCP servers", () => {
	let dir: string;
	let gbot: Gbot | undefined;
	let accounts: OAuthMcpServer;
	let port: number;
	const logs: string[] = [];
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "gbot-oauth-"));
		accounts = await startOAuthMcpServer();
		port = await freePort();
		process.env.GBOT_SECRET_KEY = KEY;
		logs.length = 0;
	});
	afterEach(async () => {
		await gbot?.close();
		gbot = undefined;
		await new Promise((resolve) => accounts.server.close(resolve));
		await rm(dir, { recursive: true, force: true });
		delete process.env.GBOT_SECRET_KEY;
	});

	const start = async () => {
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: {
						listen: `127.0.0.1:${port}`,
						token: "server-token-0123456789",
						publicUrl: `http://127.0.0.1:${port}`,
					},
					router: { batchMs: 0 },
					memory: false,
					helpers: false,
					review: false,
					feedback: false,
					compaction: false,
					users: { marco: { role: "owner", token: MARCO }, ann: { role: "member", token: ANN } },
					mcp: { accounts: { url: accounts.url, oauth: true, approval: "none" } },
				},
				dir,
			),
			{ models: scripted(), onLog: (line) => logs.push(line) },
		);
	};
	const ask = async (token: string, text: string) => {
		const response = await fetch(`http://127.0.0.1:${port}/v1/messages?wait=true`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ text }),
		});
		return ((await response.json()) as { text: string }).text;
	};

	it("signs each user in with their browser, keeps their tokens encrypted, and calls as that user", async () => {
		await start();
		expect(gbot!.mcp?.tools.accounts).toEqual([]);
		const first = /needs the owner to sign in at (\S+);/.exec(logs.join("\n"))?.[1];
		expect(first).toMatch(/\/authorize\?/);
		expect(await signIn(first as string, "marco")).toContain("Signed in to accounts for acct, as marco.");
		expect(accounts.clients).toEqual(["client-1"]);
		// The owner's sign-in brings the tools at once, without a restart.
		expect(logs.join("\n")).toContain("accounts has 1 tools after the sign-in");
		expect(gbot!.mcp?.tools.accounts).toEqual(["mcp__accounts__whoami"]);
		expect(await ask(MARCO, "who am I?")).toContain("signed in as marco");

		// And from the next start.
		await gbot!.close();
		await start();
		expect(gbot!.mcp?.tools.accounts).toEqual(["mcp__accounts__whoami"]);

		// Ann has not signed in: the agent gets a link for her, and her answer carries it.
		const refused = await ask(ANN, "who am I?");
		const link = /sign in, in their browser, then try again once they have: (\S+)/.exec(refused)?.[1];
		expect(refused).toContain("ann is not signed in to accounts");
		expect(await signIn(link as string, "ann")).toContain("as ann.");
		expect(await ask(ANN, "and now?")).toContain("signed in as ann");
		expect(await ask(MARCO, "still me?")).toContain("signed in as marco");

		// A link signs in once.
		expect(await signIn(link as string, "mallory")).toContain("unknown or has expired");

		const status = await fetch(`http://127.0.0.1:${port}/v1/oauth`, {
			headers: { authorization: `Bearer ${MARCO}` },
		});
		expect(await status.json()).toEqual({ servers: ["accounts"], signedIn: { accounts: ["marco", "ann"] } });
		const again = await fetch(`http://127.0.0.1:${port}/v1/oauth/accounts/sign-in`, {
			method: "POST",
			headers: { authorization: `Bearer ${ANN}` },
		});
		expect(await again.json()).toEqual({ signedIn: true });

		const stored = await readFile(join(dir, "oauth", "acct.enc"));
		expect(stored.toString("latin1")).not.toContain("token-");
		expect(accounts.clients).toEqual(["client-1"]);
	});

	it("refuses a store opened with another key, and sends sign-ins back to this machine without a public URL", async () => {
		const file = join(dir, "store.enc");
		const store = new OAuthStore({ callbackUrl: "https://g.example/v1/oauth/callback", file, key: KEY });
		await store.setTokens("s", "marco", { access_token: "a", token_type: "Bearer" });
		const other = new OAuthStore({ callbackUrl: "https://g.example/v1/oauth/callback", file, key: `${KEY}-other` });
		await expect(other.tokens("s", "marco")).rejects.toThrow("does not open with this GBOT_SECRET_KEY");
		expect(() => new OAuthStore({ callbackUrl: "https://g.example/cb", file, key: "short" })).toThrow(
			"32 characters",
		);
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: `127.0.0.1:${port}` },
					mcp: { a: { url: accounts.url, oauth: true } },
				},
				dir,
			),
			{ models: scripted(), onLog: (line) => logs.push(line) },
		);
		const link = /needs the owner to sign in at (\S+);/.exec(logs.join("\n"))?.[1] as string;
		expect(new URL(link).searchParams.get("redirect_uri")).toBe(`http://localhost:${port}/v1/oauth/callback`);
		// A client registered for another callback URL registers again.
		await gbot.close();
		gbot = await startGbot(
			resolveConfig(
				{
					agent,
					storage: dir,
					http: { listen: `127.0.0.1:${port}`, publicUrl: "https://gbot.example.com" },
					mcp: { a: { url: accounts.url, oauth: true } },
				},
				dir,
			),
			{ models: scripted(), onLog: (line) => logs.push(line) },
		);
		expect(accounts.clients).toEqual(["client-1", "client-2"]);
	});
});
