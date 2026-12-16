// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A local stand-in for the Anthropic Messages API, so tests can run pi-ai's real Anthropic adapter: it records each
// request body and streams back scripted responses as server-sent events.
import { createServer, type Server } from "node:http";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";

export type ResponseBlock =
	| { readonly type: "text"; readonly text: string }
	| {
			readonly type: "tool_use";
			readonly id: string;
			readonly name: string;
			readonly input: object;
			readonly toolset_name?: string;
	  };

export interface FakeMessagesApi {
	readonly baseUrl: string;
	/** Each request body, parsed. */
	readonly requests: Record<string, unknown>[];
	/** An `anthropic` provider whose `claude-opus-5-5` calls this server. */
	provider(): Provider;
	close(): Promise<void>;
}

/** Serve `responses` in order, one per request; a tool use response stops with `tool_use`. */
export async function fakeMessagesApi(responses: readonly (readonly ResponseBlock[])[]): Promise<FakeMessagesApi> {
	const requests: Record<string, unknown>[] = [];
	const server: Server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => {
			body += chunk.toString();
		});
		request.on("end", () => {
			requests.push(JSON.parse(body) as Record<string, unknown>);
			const blocks = responses[requests.length - 1];
			if (blocks === undefined) {
				response.writeHead(500, { "content-type": "application/json" }).end('{"type":"error"}');
				return;
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			const send = (event: string, data: object) =>
				response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
			send("message_start", {
				message: {
					id: `msg_${requests.length}`,
					type: "message",
					role: "assistant",
					model: "claude-opus-5-5",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 1 },
				},
			});
			for (const [index, block] of blocks.entries()) {
				if (block.type === "text") {
					send("content_block_start", { index, content_block: { type: "text", text: "" } });
					send("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
				} else {
					const { input, ...start } = block;
					send("content_block_start", { index, content_block: { ...start, input: {} } });
					send("content_block_delta", {
						index,
						delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
					});
				}
				send("content_block_stop", { index });
			}
			const stop = blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
			send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } });
			send("message_stop", {});
			response.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	return {
		baseUrl,
		requests,
		provider: () =>
			createProvider({
				id: "anthropic",
				baseUrl,
				auth: { apiKey: { name: "test key", resolve: async () => ({ auth: { apiKey: "test" }, source: "test" }) } },
				models: Object.values(ANTHROPIC_MODELS)
					.filter((model) => model.id === "claude-opus-5-5")
					.map((model) => ({ ...model, baseUrl })),
				api: anthropicMessagesApi(),
			}),
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}
