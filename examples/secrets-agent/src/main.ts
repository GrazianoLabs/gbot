// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Secrets kept out of the agent's context. The program runs a small API that wants a bearer token, and gives the
// agent that token as the secret `api`, read from EXAMPLE_API_TOKEN. A scripted agent uses it twice by placeholder:
// in a shell command, where it is an environment variable, and in the `api_get` tool's header argument. The token
// works both times, yet every result the model sees, and everything in storage, has `[secret:api]` in its place.
// Offline throughout: the model is scripted (a live model would use the placeholders the same way).
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineTool } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { defineAgent } from "@gbot/sdk";
import { resolveConfig, startGbot, transcript } from "@gbot/server";
import { Type } from "typebox";

// In real use the token comes from the server's environment file, such as ~/.env.
process.env.EXAMPLE_API_TOKEN ??= `tok_${randomBytes(12).toString("hex")}`;
const token = process.env.EXAMPLE_API_TOKEN;

// The API: it tells a caller with the right token who they are, and echoes the header it got, as careless APIs do.
const api = createServer((request, response) => {
	const given = request.headers.authorization ?? "";
	const ok = given === `Bearer ${token}`;
	response.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
	response.end(JSON.stringify(ok ? { user: "marco", seen: given } : { error: "bad token" }));
});
await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}/whoami`;

const apiGet = defineTool({
	name: "api_get",
	description: "GET a URL with an Authorization header.",
	parameters: Type.Object({ url: Type.String(), authorization: Type.String() }),
	execute: async ({ url, authorization }) => {
		const response = await fetch(url, { headers: { authorization } });
		return { output: [{ type: "text", text: `${response.status} ${await response.text()}` }] };
	},
});

// The agent's script: the shell first, then the tool, then a summary of what it saw.
const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
const node = `fetch('${url}', { headers: { authorization: 'Bearer ' + process.env.GBOT_SECRET_API } }).then(r => r.text()).then(console.log)`;
faux.setResponses([
	fauxAssistantMessage(fauxToolCall("bash", { command: `node -e "${node}"` }), { stopReason: "toolUse" }),
	fauxAssistantMessage(fauxToolCall("api_get", { url, authorization: "Bearer $GBOT_SECRET_API" }), {
		stopReason: "toolUse",
	}),
	(context) => {
		const seen = context.messages
			.filter((message) => message.role === "toolResult")
			.map((message) => (message.content as { text?: string }[]).map((block) => block.text ?? "").join(""));
		return fauxAssistantMessage(`I called the API twice:\n${seen.join("\n")}`);
	},
]);
const models = createModels();
models.setProvider(faux.provider);

const storage = await mkdtemp(join(tmpdir(), "gbot-secrets-"));
const gbot = await startGbot(
	resolveConfig({
		storage,
		agent: defineAgent({
			name: "assistant",
			model: { provider: "faux", modelId: "faux-1" },
			extensions: [CodingTools],
			tools: [apiGet],
		}),
		http: { listen: "127.0.0.1:0", token: "example-api-token-0123456789" },
		secrets: { api: { env: "EXAMPLE_API_TOKEN", tools: ["bash", "api_get"] } },
		// The scripted model has no reviewer to ask, and the reviewed-shell example shows auto-review; the reviewer would
		// see the placeholder `$GBOT_SECRET_API`, never the token.
		review: false,
	}),
	{ models },
);

try {
	console.log(`secrets: ${JSON.stringify(gbot.secrets?.names)}`);
	const answer = await gbot.host.ask("Check who I am on the API.");
	console.log(`agent: ${answer.status === "done" ? answer.text : answer.reason}`);
	const items = await transcript(gbot.host);
	console.log(`transcript has the token: ${JSON.stringify(items).includes(token)}`);
	await gbot.close();
	let inStorage = false;
	for (const name of await readdir(storage)) {
		if (name.includes(".sqlite") && (await readFile(join(storage, name))).includes(token)) inStorage = true;
	}
	console.log(`storage has the token: ${inStorage}`);
} finally {
	await gbot.close();
	api.close();
	await rm(storage, { recursive: true, force: true });
}
