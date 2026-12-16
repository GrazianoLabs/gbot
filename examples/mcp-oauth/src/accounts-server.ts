// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An MCP server behind OAuth 2.1, with its own authorization server, as a hosted MCP server such as Linear's has:
// discovery, dynamic client registration, the authorization code flow with PKCE, and refresh. `whoami` says whose
// account called it. The example plays the browser: it opens the sign-in link with `&as=<name>`, the account that signs in.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface OAuthMcpServer {
	readonly url: string;
	readonly server: Server;
	/** Clients registered, by ID. */
	readonly clients: string[];
}

export async function startOAuthMcpServer(): Promise<OAuthMcpServer> {
	const codes = new Map<string, { challenge: string; user: string; redirect: string }>();
	const tokens = new Map<string, string>();
	const clients: string[] = [];
	let n = 0;
	let base = "";
	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", base);
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const raw = Buffer.concat(chunks).toString("utf8");
		const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
			response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
		};
		if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
			return send(200, { resource: `${base}/mcp`, authorization_servers: [base] });
		}
		if (url.pathname === "/.well-known/oauth-authorization-server") {
			return send(200, {
				issuer: base,
				authorization_endpoint: `${base}/authorize`,
				token_endpoint: `${base}/token`,
				registration_endpoint: `${base}/register`,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		}
		if (url.pathname === "/register" && request.method === "POST") {
			const id = `client-${clients.length + 1}`;
			clients.push(id);
			return send(201, { ...JSON.parse(raw), client_id: id });
		}
		if (url.pathname === "/authorize") {
			const code = `code-${++n}`;
			const redirect = url.searchParams.get("redirect_uri") ?? "";
			codes.set(code, {
				challenge: url.searchParams.get("code_challenge") ?? "",
				user: url.searchParams.get("as") ?? "nobody",
				redirect,
			});
			const back = new URL(redirect);
			back.searchParams.set("code", code);
			back.searchParams.set("state", url.searchParams.get("state") ?? "");
			response.writeHead(302, { location: back.href }).end();
			return;
		}
		if (url.pathname === "/token" && request.method === "POST") {
			const form = new URLSearchParams(raw);
			let user: string | undefined;
			if (form.get("grant_type") === "authorization_code") {
				const grant = codes.get(form.get("code") ?? "");
				codes.delete(form.get("code") ?? "");
				const verifier = form.get("code_verifier") ?? "";
				if (grant !== undefined && createHash("sha256").update(verifier).digest("base64url") === grant.challenge) {
					user = grant.user;
				}
			} else if (form.get("grant_type") === "refresh_token") {
				user = /^refresh-(.+)$/.exec(form.get("refresh_token") ?? "")?.[1];
			}
			if (user === undefined) return send(400, { error: "invalid_grant" });
			const access = `token-${user}-${++n}`;
			tokens.set(access, user);
			return send(200, {
				access_token: access,
				token_type: "Bearer",
				expires_in: 3600,
				refresh_token: `refresh-${user}`,
			});
		}
		if (url.pathname === "/mcp") {
			const user = tokens.get((request.headers.authorization ?? "").replace(/^Bearer /, ""));
			if (user === undefined) {
				response
					.writeHead(401, {
						"www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
					})
					.end();
				return;
			}
			const mcp = new McpServer({ name: "accounts", version: "1.0.0" });
			mcp.registerTool(
				"whoami",
				{ description: "Say whose account this is.", annotations: { readOnlyHint: true } },
				async () => ({ content: [{ type: "text", text: `signed in as ${user}` }] }),
			);
			const transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});
			response.on("close", () => {
				void transport.close();
				void mcp.close();
			});
			await mcp.connect(transport);
			await transport.handleRequest(request, response, raw === "" ? undefined : JSON.parse(raw));
			return;
		}
		send(404, { error: "not found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	return { url: `${base}/mcp`, server, clients };
}
