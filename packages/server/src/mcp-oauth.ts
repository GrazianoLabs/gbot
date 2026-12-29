// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// OAuth sign-in for remote MCP servers (refreshingToken() in oauth.ts is the hand-made alternative). gbot is the OAuth client: it finds the server's authorization server, registers
// itself there when the server allows it (dynamic client registration), and keeps each user's tokens, encrypted with
// AES-256-GCM under GBOT_SECRET_KEY, in `<storage>/oauth/<agent>.enc`. A user who has not signed in gets a link; the
// browser comes back to `<publicUrl>/v1/oauth/callback`, where gbot trades the code for tokens. See "OAuth sign-in"
// in docs/PROGRAMMERS_MANUAL.md.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
	OAuthClientInformationMixed,
	OAuthClientMetadata,
	OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Webhook } from "./api.ts";

/** An MCP server's `oauth` setting: `true`, or what to tell its authorization server. */
export interface McpOAuthSettings {
	/** A client registered by hand, for a server without dynamic registration. Default: register at first sign-in. */
	readonly clientId?: string;
	readonly clientSecret?: string;
	/** The scopes to ask for, space-separated. Default: what the server says it supports. */
	readonly scope?: string;
}

/** Where sign-ins come back to, and the key tokens are kept under. */
export interface OAuthOptions {
	/** The callback URL the browser comes back to, such as `https://gbot.example.com/v1/oauth/callback`. */
	readonly callbackUrl: string;
	/** The encryption key: at least 32 characters, such as `openssl rand -hex 32`. Default `GBOT_SECRET_KEY`. */
	readonly key?: string;
	/** The encrypted store, such as `<storage>/oauth/<agent>.enc`. */
	readonly file: string;
	/** The client name the authorization server shows on its consent page. Default `gbot`. */
	readonly clientName?: string;
	readonly onLog?: (line: string) => void;
}

interface Pending {
	readonly server: string;
	readonly user: string;
	verifier?: string;
	readonly createdAt: number;
}

interface Stored {
	clients: Record<string, OAuthClientInformationMixed>;
	tokens: Record<string, Record<string, OAuthTokens>>;
	pending: Record<string, Pending>;
}

/** The AES-256 key for a `GBOT_SECRET_KEY` value. */
export function secretKey(value: string): Buffer {
	return createHash("sha256").update(value).digest();
}

/** `text` encrypted with AES-256-GCM under `key`, as gbot keeps its encrypted files. */
export function seal(key: Buffer, text: string): Buffer {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
	return Buffer.concat([Buffer.from("gbot1"), iv, cipher.getAuthTag(), body]);
}

/** The text `seal()` encrypted; `file` names the data in errors. */
export function unseal(key: Buffer, data: Buffer, file: string): string {
	if (data.subarray(0, 5).toString() !== "gbot1") throw new Error(`${file} is not a gbot encrypted file`);
	const iv = data.subarray(5, 17);
	const tag = data.subarray(17, 33);
	const decipher = createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAuthTag(tag);
	try {
		return Buffer.concat([decipher.update(data.subarray(33)), decipher.final()]).toString("utf8");
	} catch {
		throw new Error(`${file} does not open with this GBOT_SECRET_KEY`);
	}
}

/** A sign-in link stays good this long. */
const PENDING_MS = 30 * 60 * 1000;

/** The callback route of the API. */
export const OAUTH_CALLBACK_PATH = "/v1/oauth/callback";

/** An agent's OAuth tokens, encrypted on disk. One process owns the file, as it owns the agent's storage. */
export class OAuthStore {
	readonly callbackUrl: string;
	readonly clientName: string;
	private readonly file: string;
	private readonly key: Buffer;
	private data: Stored | undefined;
	private writing: Promise<void> = Promise.resolve();

	constructor(options: OAuthOptions) {
		const key = options.key ?? process.env.GBOT_SECRET_KEY;
		if (key === undefined || key.length < 32) {
			throw new TypeError(
				"MCP OAuth needs an encryption key of at least 32 characters in GBOT_SECRET_KEY (openssl rand -hex 32)",
			);
		}
		if (!/^https?:\/\//.test(options.callbackUrl)) throw new TypeError("the OAuth callback URL must be http(s)");
		this.key = secretKey(key);
		this.file = options.file;
		this.callbackUrl = options.callbackUrl;
		this.clientName = options.clientName ?? "gbot";
	}

	private async load(): Promise<Stored> {
		if (this.data !== undefined) return this.data;
		let text: Buffer | undefined;
		try {
			text = await readFile(this.file);
		} catch {
			// No sign-ins yet.
		}
		const empty: Stored = { clients: {}, tokens: {}, pending: {} };
		this.data = text === undefined ? empty : { ...empty, ...(JSON.parse(this.decrypt(text)) as Stored) };
		return this.data;
	}

	private async save(): Promise<void> {
		const data = this.data;
		if (data === undefined) return;
		const now = Date.now();
		for (const [state, pending] of Object.entries(data.pending)) {
			if (now - pending.createdAt > PENDING_MS) delete data.pending[state];
		}
		const body = this.encrypt(JSON.stringify(data));
		this.writing = this.writing.then(async () => {
			await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
			const temporary = `${this.file}.${process.pid}.tmp`;
			await writeFile(temporary, body, { mode: 0o600 });
			await rename(temporary, this.file);
		});
		await this.writing;
	}

	private encrypt(text: string): Buffer {
		return seal(this.key, text);
	}

	private decrypt(data: Buffer): string {
		return unseal(this.key, data, this.file);
	}

	async client(server: string): Promise<OAuthClientInformationMixed | undefined> {
		return (await this.load()).clients[server];
	}

	async setClient(server: string, client: OAuthClientInformationMixed): Promise<void> {
		(await this.load()).clients[server] = client;
		await this.save();
	}

	async tokens(server: string, user: string): Promise<OAuthTokens | undefined> {
		return (await this.load()).tokens[server]?.[user];
	}

	async setTokens(server: string, user: string, tokens: OAuthTokens): Promise<void> {
		const data = await this.load();
		data.tokens[server] = { ...data.tokens[server], [user]: tokens };
		await this.save();
	}

	/** Forget a user's tokens, such as after a sign-out or a refresh token the server no longer takes. */
	async signOut(server: string, user: string): Promise<void> {
		const data = await this.load();
		if (data.tokens[server]?.[user] === undefined) return;
		delete data.tokens[server][user];
		await this.save();
	}

	/** The users signed in to each server. */
	async signedIn(): Promise<Record<string, string[]>> {
		const data = await this.load();
		return Object.fromEntries(Object.entries(data.tokens).map(([server, users]) => [server, Object.keys(users)]));
	}

	async startPending(state: string, server: string, user: string): Promise<void> {
		(await this.load()).pending[state] = { server, user, createdAt: Date.now() };
		await this.save();
	}

	async setVerifier(state: string, verifier: string): Promise<void> {
		const pending = (await this.load()).pending[state];
		if (pending === undefined) throw new Error("no sign-in is waiting for this verifier");
		pending.verifier = verifier;
		await this.save();
	}

	async pending(state: string): Promise<Pending | undefined> {
		const pending = (await this.load()).pending[state];
		return pending === undefined || Date.now() - pending.createdAt > PENDING_MS ? undefined : pending;
	}

	async endPending(state: string): Promise<void> {
		delete (await this.load()).pending[state];
		await this.save();
	}
}

/**
 * One user's OAuth client for one MCP server, as the MCP SDK uses it. `redirectToAuthorization()` does not open
 * anything: it keeps the link, which gbot hands to the user.
 */
export class UserOAuthProvider implements OAuthClientProvider {
	readonly server: string;
	readonly user: string;
	/** The sign-in link of the last flow started, for the user to open. */
	link: URL | undefined;
	private readonly store: OAuthStore;
	private readonly settings: McpOAuthSettings;
	/** The state of the flow this provider is in: a new one it starts, or the one a callback finishes. */
	private flow: string | undefined;

	constructor(store: OAuthStore, server: string, user: string, settings: McpOAuthSettings = {}, state?: string) {
		this.store = store;
		this.server = server;
		this.user = user;
		this.settings = settings;
		this.flow = state;
	}

	get redirectUrl(): string {
		return this.store.callbackUrl;
	}

	get clientMetadata(): OAuthClientMetadata {
		return {
			client_name: this.store.clientName,
			redirect_uris: [this.store.callbackUrl],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: this.settings.clientSecret === undefined ? "none" : "client_secret_post",
			...(this.settings.scope === undefined ? {} : { scope: this.settings.scope }),
		};
	}

	async state(): Promise<string> {
		const state = randomBytes(24).toString("base64url");
		await this.store.startPending(state, this.server, this.user);
		this.flow = state;
		return state;
	}

	async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
		if (this.settings.clientId !== undefined) {
			return {
				client_id: this.settings.clientId,
				...(this.settings.clientSecret === undefined ? {} : { client_secret: this.settings.clientSecret }),
			};
		}
		const client = await this.store.client(this.server);
		// A client registered for another callback URL (the port or the public URL changed since) registers again.
		const uris = (client as { redirect_uris?: unknown } | undefined)?.redirect_uris;
		if (Array.isArray(uris) && !uris.includes(this.store.callbackUrl)) return undefined;
		return client;
	}

	async saveClientInformation(client: OAuthClientInformationMixed): Promise<void> {
		if (this.settings.clientId === undefined) await this.store.setClient(this.server, client);
	}

	tokens(): Promise<OAuthTokens | undefined> {
		return this.store.tokens(this.server, this.user);
	}

	saveTokens(tokens: OAuthTokens): Promise<void> {
		return this.store.setTokens(this.server, this.user, tokens);
	}

	redirectToAuthorization(url: URL): void {
		this.link = url;
	}

	async saveCodeVerifier(verifier: string): Promise<void> {
		if (this.flow === undefined) throw new Error("no sign-in flow to keep a verifier for");
		await this.store.setVerifier(this.flow, verifier);
	}

	async codeVerifier(): Promise<string> {
		const pending = this.flow === undefined ? undefined : await this.store.pending(this.flow);
		if (pending?.verifier === undefined) throw new Error("this sign-in link has expired; ask for a new one");
		return pending.verifier;
	}

	/** The server's tokens are no good: forget them, and the client too when the server forgot it. */
	async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
		if (scope === "all" || scope === "tokens") await this.store.signOut(this.server, this.user);
	}
}

/** One agent's OAuth MCP servers, as the callback needs them. */
export interface OAuthServers {
	readonly agent: string;
	readonly store: OAuthStore;
	/** Each OAuth server's URL and settings, by name. */
	readonly servers: Readonly<Record<string, { readonly url: string; readonly settings: McpOAuthSettings }>>;
	/** Called after a user signed in to a server, such as to list its tools. */
	readonly signedIn?: (server: string, user: string) => void | Promise<void>;
}

/**
 * Start a sign-in: the link `user` opens to sign in to `server`, or `undefined` when they already are (gbot has tokens
 * that work or refresh).
 */
export async function signInLink(
	store: OAuthStore,
	server: string,
	url: string,
	user: string,
	settings: McpOAuthSettings = {},
): Promise<URL | undefined> {
	const provider = new UserOAuthProvider(store, server, user, settings);
	const result = await auth(provider, {
		serverUrl: url,
		...(settings.scope === undefined ? {} : { scope: settings.scope }),
	});
	return result === "AUTHORIZED" ? undefined : provider.link;
}

/** The API route the browser comes back to after a sign-in, for every agent on the server. */
export function oauthWebhook(
	servers: readonly OAuthServers[] | (() => readonly OAuthServers[]),
	onLog?: (line: string) => void,
): Webhook {
	return {
		path: OAUTH_CALLBACK_PATH,
		async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
			const url = new URL(request.url ?? "/", "http://gbot");
			const page = (status: number, text: string) => {
				response.writeHead(status, {
					"content-type": "text/html; charset=utf-8",
					"cache-control": "no-store",
					"content-security-policy": "default-src 'none'",
					"referrer-policy": "no-referrer",
				});
				const safe = text.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
				response.end(`<!doctype html><meta charset="utf-8"><title>gbot</title><p>${safe}</p>`);
			};
			if (request.method !== "GET" || url.pathname !== OAUTH_CALLBACK_PATH) return page(404, "Not found.");
			const state = url.searchParams.get("state") ?? "";
			const code = url.searchParams.get("code");
			const error = url.searchParams.get("error");
			const agents = typeof servers === "function" ? servers() : servers;
			for (const agent of agents) {
				const pending = await agent.store.pending(state);
				if (pending === undefined) continue;
				const server = agent.servers[pending.server];
				if (server === undefined || error !== null || code === null) {
					await agent.store.endPending(state);
					return page(
						400,
						server === undefined
							? `This agent has no OAuth server ${pending.server} now.`
							: `The sign-in to ${pending.server} did not complete: ${error ?? "no code"}.`,
					);
				}
				try {
					const provider = new UserOAuthProvider(
						agent.store,
						pending.server,
						pending.user,
						server.settings,
						state,
					);
					await auth(provider, { serverUrl: server.url, authorizationCode: code });
				} catch (failure) {
					onLog?.(`oauth: ${agent.agent}/${pending.server}: ${(failure as Error).message}`);
					return page(502, `Signing in to ${pending.server} failed: ${(failure as Error).message}`);
				} finally {
					// A link signs in once.
					await agent.store.endPending(state);
				}
				onLog?.(`oauth: ${pending.user} signed in to ${pending.server} for ${agent.agent}`);
				await agent.signedIn?.(pending.server, pending.user);
				return page(
					200,
					`Signed in to ${pending.server} for ${agent.agent}, as ${pending.user}. You can close this page.`,
				);
			}
			return page(400, "This sign-in link is unknown or has expired; ask the agent for a new one.");
		},
	};
}
