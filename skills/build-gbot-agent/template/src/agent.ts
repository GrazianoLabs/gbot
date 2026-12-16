// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// My agent: an order desk that looks orders up and never guesses. Tools that change things outside gbot go behind
// requireApproval() (the manual's section 7, Approvals).
import { defineTool } from "@earendil-works/pi-durable";
import { defineAgent } from "@gbot/sdk";
import { Type } from "typebox";

/** The stand-in for a real data source. Replace it with your API, database or an MCP server in the config. */
const ORDERS: Record<string, string> = { A100: "shipped on 2026-11-28", A101: "waiting for payment" };

const lookupOrder = defineTool({
	name: "lookup_order",
	description: "The status of an order, by its ID (such as A100).",
	parameters: Type.Object({ id: Type.String({ description: "The order ID, such as A100" }) }),
	replay: "safe", // a read: safe to run again after a crash
	execute: async ({ id }) => {
		const status = ORDERS[id.trim().toUpperCase()];
		if (status === undefined) throw new Error(`No order ${id}. Ask the customer to check the ID.`);
		return { output: [{ type: "text", text: `${id}: ${status}` }] };
	},
});

export default defineAgent({
	name: "my-agent",
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions:
		"You answer questions about orders. Look every order up with lookup_order; never guess a status. " +
		"Answer in one or two sentences.",
	tools: [lookupOrder],
});
