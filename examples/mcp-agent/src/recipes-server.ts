// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A small MCP server: `find_recipe` (read-only) and `add_to_shopping_list` (a write). `node src/recipes-server.ts`
// serves it over stdio, as gbot runs a host server from `command`; `startHttpServer()` serves it over Streamable HTTP,
// as a remote server, and checks a bearer token.
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const RECIPES: Record<string, string[]> = {
	pancakes: ["flour", "milk", "eggs", "butter"],
	omelette: ["eggs", "butter", "cheese"],
};

export function recipesServer(list: string[]): McpServer {
	const server = new McpServer({ name: "recipes", version: "1.0.0" });
	server.registerTool(
		"find_recipe",
		{
			description: "Find a recipe's ingredients.",
			inputSchema: { dish: z.string() },
			annotations: { readOnlyHint: true },
		},
		async ({ dish }) => {
			const ingredients = RECIPES[dish.toLowerCase()];
			return ingredients === undefined
				? { content: [{ type: "text", text: `No recipe for ${dish}.` }], isError: true }
				: { content: [{ type: "text", text: `${dish}: ${ingredients.join(", ")}` }] };
		},
	);
	server.registerTool(
		"add_to_shopping_list",
		{ description: "Add items to the owner's shopping list.", inputSchema: { items: z.array(z.string()) } },
		async ({ items }) => {
			list.push(...items);
			return { content: [{ type: "text", text: `The shopping list has ${list.length} items.` }] };
		},
	);
	return server;
}

/** Serve over Streamable HTTP, without sessions, on a free port. Requests need `Authorization: Bearer <token>`. */
export async function startHttpServer(token: string, list: string[]): Promise<{ url: string; server: Server }> {
	const server = createServer(async (request, response) => {
		if (request.headers.authorization !== `Bearer ${token}`) {
			response.writeHead(401).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		const mcp = recipesServer(list);
		response.on("close", () => {
			void transport.close();
			void mcp.close();
		});
		await mcp.connect(transport);
		await transport.handleRequest(request, response, body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, server };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	await recipesServer([]).connect(new StdioServerTransport());
}
