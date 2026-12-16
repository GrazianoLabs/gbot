// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An MCP server on the agent's own machine. With `runOn: "computer"`, gbot starts the server's `command` inside the
// machine over SSH at its first call, runs its `install` once (the machine's disk keeps what it installed), and gives
// it only its `env` and the secrets it names: here NOTES_TOKEN, and not the Anthropic key gbot holds. When the machine
// is saved the server ends with it, and the next call brings both back.
//
// With GBOT_FC=1 on a host where `infra/firecracker/setup.sh desktop` built the desktop image, the machine is a
// Firecracker microVM and the server is Playwright's (`gbot-playwright-mcp`), driving the desktop's Chrome, which
// `gbot view` shows. Otherwise the machine is testVm() and the server is src/machine-server.ts, so this runs anywhere.
// Uses Claude Haiku 5.5 when ANTHROPIC_API_KEY is set (GBOT_MODEL overrides), otherwise a scripted model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	firecrackerComputer,
	firecrackerHostProblem,
	type MicrovmComputer,
	microvmComputer,
	testVm,
} from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { gbotModels, type McpServerSettings, resolveConfig, startGbot } from "@gbot/server";

const data = await mkdtemp(join(tmpdir(), "gbot-vm-mcp-"));
const firecracker = process.env.GBOT_FC === "1";
if (firecracker) {
	const problem = await firecrackerHostProblem({ image: "desktop" });
	if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
}
const live = Boolean(process.env.ANTHROPIC_API_KEY);
// A stand-in secret, so the example shows which secrets reach the machine.
process.env.GBOT_EXAMPLE_NOTES_TOKEN ??= "notes-token-0123456789";

const server: McpServerSettings = firecracker
	? { runOn: "computer", command: "gbot-playwright-mcp", approval: "none" }
	: {
			runOn: "computer",
			command: process.execPath,
			args: [join(import.meta.dirname, "machine-server.ts")],
			install: "echo 'installing the machine server' >&2",
			env: { GREETING: "hello from the config" },
			secrets: { NOTES_TOKEN: "notes" },
		};
const name = firecracker ? "browser" : "machine";
const question = firecracker
	? "Open https://example.com in the browser and tell me the page's title."
	: "Where does your machine MCP server run, and what was it given?";

const agent = defineAgent({
	name: "vm-mcp",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions: "Use your MCP tools to answer, in one or two sentences.",
});

function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const call = firecracker
		? fauxToolCall("mcp__browser__browser_navigate", { url: "https://example.com" })
		: fauxToolCall("mcp__machine__machine_info", {});
	const report = (context: { messages: { role: string; content: unknown }[] }) => {
		const result = context.messages.findLast((message) => message.role === "toolResult");
		const blocks = (result?.content ?? []) as { text?: string }[];
		const text = blocks.map((block) => block.text ?? "").join("");
		const found = /host [^<]+|Page Title: [^\n]+/.exec(text)?.[0] ?? text.slice(0, 200);
		return fauxAssistantMessage(`The server says: ${found.trim()}`);
	};
	const step = () => fauxAssistantMessage(call, { stopReason: "toolUse" });
	faux.setResponses([step, report, step, report]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

let computer: MicrovmComputer | undefined;
const gbot = await startGbot(
	resolveConfig(
		{
			agent,
			storage: data,
			http: { listen: "127.0.0.1:0" },
			router: { batchMs: 0 },
			memory: false,
			helpers: false,
			review: false,
			feedback: false,
			computer: () => {
				computer = firecracker
					? firecrackerComputer({ stateDir: join(data, "vm"), image: "desktop", memMib: 2048 })
					: microvmComputer(testVm({ root: join(data, "machine") }));
				return computer;
			},
			secrets: { notes: { env: "GBOT_EXAMPLE_NOTES_TOKEN" } },
			mcp: { [name]: server },
		},
		data,
	),
	{ models: live ? await gbotModels() : scripted(), onLog: (line) => console.log(`[gbot] ${line}`) },
);

async function ask(text: string): Promise<void> {
	const id = gbot.router.accept({ channel: "http", text });
	const status = (await gbot.router.wait(id)) as { text?: string; reason?: string; detail?: string };
	console.log(
		`> ${text}\n${status.text ?? `${status.reason}${status.detail === undefined ? "" : ` (${status.detail})`}`}`,
	);
}

try {
	console.log(firecracker ? "machine: Firecracker microVM, desktop image" : "machine: testVm (set GBOT_FC=1)");
	await ask(question);
	await computer?.suspend();
	console.log(`saved the machine: ${computer?.suspended}`);
	await ask(`Again: ${question}`);
} finally {
	await gbot.close();
	await computer?.stop();
	await rm(data, { recursive: true, force: true });
}
