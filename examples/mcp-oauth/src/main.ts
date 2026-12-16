// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// OAuth sign-in to an MCP server, per user. The accounts server wants an OAuth token; gbot registers itself with the
// server's authorization server, and each user signs in in their own browser. Marco, the owner, signs in from the
// link gbot logs at start; his sign-in lists the server's tools, which the agent has from the next start. Ann's first
// call gets a link instead of an answer, which the agent hands her; once she has signed in, her calls use her token,
// and Marco's his. Tokens are kept encrypted under GBOT_SECRET_KEY in <storage>/oauth/<agent>.enc.
//
// Everything runs on this machine: the browser is played by fetch(). Uses Claude Haiku 5.5 when ANTHROPIC_API_KEY is
// set (GBOT_MODEL overrides), otherwise a scripted model that calls whoami for each message.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineAgent } from "@gbot/sdk";
import { type GbotConfig, gbotModels, resolveConfig, startGbot } from "@gbot/server";
import { startOAuthMcpServer } from "./accounts-server.ts";

const live = Boolean(process.env.ANTHROPIC_API_KEY);
// In a real deployment: `openssl rand -hex 32`, kept in the environment.
process.env.GBOT_SECRET_KEY ??= "example-key-0123456789abcdef0123456789";

const agent = defineAgent({
	name: "accounts",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions:
		"Call mcp__accounts__whoami for every message and say what it said. If it says the user must sign in, give " +
		"them the link exactly as it is.",
});

function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	type Message = { role: string; content: unknown };
	const respond = (context: { messages: unknown[] }) => {
		const last = (context.messages as Message[]).findLast((message) => message.role !== "system") as Message;
		if (last.role !== "toolResult") {
			return fauxAssistantMessage(fauxToolCall("mcp__accounts__whoami", {}), { stopReason: "toolUse" });
		}
		const text = (last.content as { text?: string }[]).map((block) => block.text ?? "").join("");
		return fauxAssistantMessage(text.replace(/<\/?untrusted-mcp-output[^>]*>/g, "").trim());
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
	}) as Provider;
	const models = createModels();
	models.setProvider(provider);
	return models;
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

/** The browser: open the sign-in link as `account`, and follow the redirect back to gbot. */
async function signIn(link: string, account: string): Promise<string> {
	const authorize = await fetch(`${link}&as=${account}`, { redirect: "manual" });
	const page = await (await fetch(authorize.headers.get("location") as string)).text();
	return page
		.replace(/<title>.*?<\/title>/, "")
		.replace(/<[^>]+>/g, "")
		.trim();
}

const accounts = await startOAuthMcpServer();
const data = await mkdtemp(join(tmpdir(), "gbot-mcp-oauth-"));
const port = await freePort();
const api = `http://127.0.0.1:${port}`;
const tokens = { marco: "marco-0123456789abcdef", ann: "ann-0123456789abcdefgh" };
const logs: string[] = [];
const config: GbotConfig = {
	agent,
	storage: data,
	// In a real deployment, publicUrl is where the tunnel reaches the API, such as https://gbot.example.com.
	http: { listen: `127.0.0.1:${port}`, token: "server-token-0123456789", publicUrl: api },
	router: { batchMs: 0 },
	memory: false,
	helpers: false,
	review: false,
	feedback: false,
	users: { marco: { role: "owner", token: tokens.marco }, ann: { role: "member", token: tokens.ann } },
	mcp: { accounts: { url: accounts.url, oauth: true, approval: "none" } },
};
const start = async () =>
	startGbot(resolveConfig(config, data), {
		models: live ? await gbotModels() : scripted(),
		onLog: (line) => logs.push(line),
	});

async function ask(user: keyof typeof tokens, text: string): Promise<string> {
	const response = await fetch(`${api}/v1/messages?wait=true`, {
		method: "POST",
		headers: { authorization: `Bearer ${tokens[user]}`, "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	const answer = ((await response.json()) as { text?: string; reason?: string }).text ?? "";
	console.log(`${user}: ${text}\n  -> ${answer.replace(/https?:\/\/\S+/, "<link>")}`);
	return answer;
}

let gbot = await start();
try {
	const link = /needs the owner to sign in at (\S+);/.exec(logs.join("\n"))?.[1];
	console.log(
		`at start: the agent has ${gbot.mcp?.tools.accounts?.length} accounts tools; gbot logged a link for marco`,
	);
	console.log(`marco's browser: ${await signIn(link as string, "marco")}`);
	await gbot.close();
	gbot = await start();
	console.log(`after a restart: the agent has ${gbot.mcp?.tools.accounts?.length} accounts tool`);
	await ask("marco", "Whose account is this?");
	const refused = await ask("ann", "Whose account is this?");
	const hers = /https?:\/\/\S+authorize\S+/.exec(refused)?.[0];
	console.log(`ann's browser: ${await signIn((hers as string).replace(/[.)]+$/, ""), "ann")}`);
	await ask("ann", "And now?");
	const status = await fetch(`${api}/v1/oauth`, { headers: { authorization: `Bearer ${tokens.marco}` } });
	console.log(`signed in: ${JSON.stringify(((await status.json()) as { signedIn: unknown }).signedIn)}`);
} finally {
	await gbot.close();
	await new Promise((resolve) => accounts.server.close(resolve));
	await rm(data, { recursive: true, force: true });
}
