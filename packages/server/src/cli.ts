// gbot command line.
//
//   node packages/server/src/cli.ts chat <agent-module> [--data <dir>] [--faux]
//
// `chat` hosts the agent exported by <agent-module> (its default export, or `agent`) and talks to it on stdin and
// stdout. Its storage is <dir>/<agent name>.sqlite (default dir: .data). On start it first finishes any input a
// previous process accepted but never answered, for example because it was killed. `--faux` replaces the model with
// an offline echo model, for trying the CLI without an API key.
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { localComputer } from "@gbot/computer";
import { type AgentDefinition, defineAgent } from "@gbot/sdk";
import { AgentHost, type AskResult } from "./agent-host.ts";

const USAGE = `usage: gbot chat <agent-module> [--data <dir>] [--faux]

  chat <agent-module>  host the agent the module exports (default export or \`agent\`) and talk to it on stdin
  --data <dir>         storage directory; the agent lives in <dir>/<name>.sqlite (default .data)
  --faux               offline echo model instead of Claude; otherwise ANTHROPIC_API_KEY must be set
  -h, --help           show this text`;

async function main(argv: string[]): Promise<number> {
	let parsed: ReturnType<typeof parseCli>;
	try {
		parsed = parseCli(argv);
	} catch (error) {
		console.error(`gbot: ${(error as Error).message}\n${USAGE}`);
		return 2;
	}
	const { values, positionals } = parsed;
	if (values.help || positionals[0] === "help") {
		console.log(USAGE);
		return 0;
	}
	const [command, modulePath] = positionals;
	if (command !== "chat" || modulePath === undefined) {
		console.error(USAGE);
		return 2;
	}

	let agent = await loadAgent(modulePath);
	const models = createModels();
	let beforeAsk = () => {};
	if (values.faux) {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		models.setProvider(faux.provider);
		agent = defineAgent({ ...agent, model: { provider: "faux", modelId: "faux-1" } });
		beforeAsk = () =>
			faux.appendResponses([(context) => fauxAssistantMessage(`echo: ${lastUserText(context.messages)}`)]);
	} else if (process.env.ANTHROPIC_API_KEY) {
		models.setProvider(anthropicProvider());
	} else {
		console.error("ANTHROPIC_API_KEY is not set. Set it, or pass --faux for an offline echo model.");
		return 2;
	}

	const data = resolve(values.data);
	await mkdir(data, { recursive: true });
	const storagePath = join(data, `${agent.name}.sqlite`);
	const host = await AgentHost.open({
		agent,
		storage: await openNodeSqliteStorage(storagePath),
		models,
		env: localComputer({ root: join(data, "computer") }),
	});
	console.error(`gbot: ${agent.name} ready, storage ${storagePath}. Type a message; Ctrl-D to quit.`);

	try {
		for (const input of await host.pending()) {
			beforeAsk();
			console.log(
				`agent (resumed${input.requestId ? ` ${input.requestId}` : ""})> ${show(await host.waitForSubmission(input.submissionId))}`,
			);
		}
		const lines = createInterface({ input: process.stdin, terminal: process.stdin.isTTY });
		if (process.stdin.isTTY) lines.setPrompt("you> ");
		lines.prompt();
		for await (const line of lines) {
			const text = line.trim();
			if (text !== "") {
				beforeAsk();
				console.log(`agent> ${show(await host.ask(text, { requestId: `cli:${randomUUID()}` }))}`);
			}
			lines.prompt();
		}
	} finally {
		await host.close();
	}
	return 0;
}

function parseCli(argv: string[]) {
	return parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			data: { type: "string", default: ".data" },
			faux: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
}

async function loadAgent(modulePath: string): Promise<AgentDefinition> {
	const module = (await import(pathToFileURL(resolve(modulePath)).href)) as {
		default?: AgentDefinition;
		agent?: AgentDefinition;
	};
	const agent = module.default ?? module.agent;
	if (agent === undefined || typeof agent.name !== "string") {
		throw new Error(`${modulePath} must export an agent made with defineAgent(), as default or as \`agent\``);
	}
	return agent;
}

function show(result: AskResult): string {
	return result.status === "done" ? result.text : `[unanswered: ${result.reason}]`;
}

function lastUserText(messages: readonly { role: string; content: unknown }[]): string {
	const content = messages.findLast((message) => message.role === "user")?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (block?.type === "text" ? block.text : "")).join("");
}

process.exitCode = await main(process.argv.slice(2));
