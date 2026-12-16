// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The CRM's MCP server, over Streamable HTTP with a bearer token, as a CRM vendor's endpoint would be. Lookups are
// marked read-only; the four tools that change the account are not. `node src/crm-server.ts` serves it on
// 127.0.0.1:8091 (CRM_PORT) with the token in CRM_TOKEN, for `gbot serve`.
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { Crm, type Result } from "./crm.ts";

const reply = (result: Result) => ({
	content: [{ type: "text" as const, text: result.text }],
	...(result.isError ? { isError: true } : {}),
});
const session = { session: z.string().describe("The session from verify_subscriber.") };
const read = { readOnlyHint: true };

export function crmServer(crm: Crm): McpServer {
	const server = new McpServer({ name: "vela-crm", version: "1.0.0" });
	server.registerTool(
		"verify_subscriber",
		{
			description:
				"Verify the subscriber with their account ID (A-####) and 4-digit PIN. Returns a session for the other tools, " +
				"which reach only that account.",
			inputSchema: { account_id: z.string(), pin: z.string() },
			annotations: read,
		},
		async ({ account_id, pin }) => reply(crm.verify(account_id, pin)),
	);
	server.registerTool(
		"get_account",
		{
			description: "The account: name, plan, status, devices and care notes.",
			inputSchema: session,
			annotations: read,
		},
		async (args) => reply(crm.getAccount(args.session)),
	);
	server.registerTool(
		"get_billing",
		{
			description: "The card on file, balance due, invoices and credits.",
			inputSchema: session,
			annotations: read,
		},
		async (args) => reply(crm.getBilling(args.session)),
	);
	server.registerTool(
		"get_entitlements",
		{
			description: "The packages the account is entitled to, and each one's provisioning status.",
			inputSchema: session,
			annotations: read,
		},
		async (args) => reply(crm.getEntitlements(args.session)),
	);
	server.registerTool(
		"resend_entitlements",
		{
			description: "Send the account's entitlements to its devices again: activates paid packages stuck as pending.",
			inputSchema: session,
		},
		async (args) => reply(crm.resendEntitlements(args.session)),
	);
	server.registerTool(
		"send_payment_link",
		{ description: "Text the subscriber a link to pay what is due.", inputSchema: session },
		async (args) => reply(crm.sendPaymentLink(args.session)),
	);
	server.registerTool(
		"open_ticket",
		{
			description: "Open a ticket for a technician or a human agent, for what care cannot fix itself.",
			inputSchema: { ...session, summary: z.string(), priority: z.enum(["low", "normal", "high"]) },
		},
		async (args) => reply(crm.openTicket(args.session, args.summary, args.priority)),
	);
	server.registerTool(
		"issue_credit",
		{
			description: "Credit the account against one invoice, in EUR. Follows the credit policy.",
			inputSchema: { ...session, invoice_id: z.string(), amount_eur: z.number(), reason: z.string() },
		},
		async (args) => reply(crm.issueCredit(args.session, args.invoice_id, args.amount_eur, args.reason)),
	);
	return server;
}

/** Serve `crm` over Streamable HTTP, without sessions. Requests need `Authorization: Bearer <token>`. */
export async function startCrmServer(
	crm: Crm,
	token: string,
	port = 0,
): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
	const server = createServer(async (request, response) => {
		if (request.headers.authorization !== `Bearer ${token}`) {
			response.writeHead(401).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		const mcp = crmServer(crm);
		response.on("close", () => {
			void transport.close();
			void mcp.close();
		});
		await mcp.connect(transport);
		await transport.handleRequest(request, response, body);
	});
	await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
	return {
		url,
		server,
		close: () => {
			server.closeAllConnections();
			return new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const token = process.env.CRM_TOKEN;
	if (token === undefined || token.length < 16) throw new Error("set CRM_TOKEN to a token of 16 characters or more");
	const { url } = await startCrmServer(new Crm(), token, Number(process.env.CRM_PORT ?? 8091));
	console.log(`Vela CRM over MCP at ${url}`);
}
