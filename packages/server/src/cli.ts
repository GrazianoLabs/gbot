// gbot command line.
//
//   node packages/server/src/cli.ts chat <agent-module> [--data <dir>] [--faux]
//   node packages/server/src/cli.ts view [--listen <host:port>] [--vnc <host:port>] [--control]
//
// `chat` hosts the agent exported by <agent-module> (its default export, or `agent`) and talks to it on stdin and
// stdout. Its storage is <dir>/<agent name>.sqlite (default dir: .data). On start it first finishes any input a
// previous process accepted but never answered, for example because it was killed. `--faux` replaces the model with
// an offline echo model, for trying the CLI without an API key.
//
// `view` serves a web page that shows the agent's screen, the desktop image's VNC server, until Ctrl-C. Viewers only
// watch unless `--control` is given. The page's link carries a token: GBOT_VIEW_TOKEN, or a new random one.
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { localComputer } from "@gbot/computer";
import { type AgentDefinition, defineAgent } from "@gbot/sdk";
import { AgentHost, type AskResult } from "./agent-host.ts";
import { type HostPort, startViewServer, viewUrl } from "./view.ts";

const USAGE = `usage: gbot chat <agent-module> [--data <dir>] [--faux]
       gbot view [--listen <host:port>] [--vnc <host:port>] [--control]

  chat <agent-module>  host the agent the module exports (default export or \`agent\`) and talk to it on stdin
  --data <dir>         storage directory; the agent lives in <dir>/<name>.sqlite (default .data)
  --faux               offline echo model instead of Claude; otherwise ANTHROPIC_API_KEY must be set

  view                 serve a page that shows the agent's screen, until Ctrl-C
  --listen <host:port> where the page listens (default 127.0.0.1:6080; 0.0.0.0:6080 for other machines)
  --vnc <host:port>    the desktop's VNC server (default 172.16.0.2:5900, the desktop VM)
  --control            let viewers use the mouse and keyboard; by default they only watch
                       the link's token is GBOT_VIEW_TOKEN if set, else new each time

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
	if (command === "view" && positionals.length === 1) return await view(values);
	if (command !== "chat" || modulePath === undefined) {
		console.error(USAGE);
		return 2;
	}
	return await chat(modulePath, values);
}

type Values = ReturnType<typeof parseCli>["values"];

async function chat(modulePath: string, values: Values): Promise<number> {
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
		storage: await openSqlite(storagePath),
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
			listen: { type: "string", default: "127.0.0.1:6080" },
			vnc: { type: "string", default: "172.16.0.2:5900" },
			control: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
}

async function view(values: Values): Promise<number> {
	let listen: HostPort;
	let vnc: HostPort;
	try {
		listen = hostPort(values.listen, "--listen");
		vnc = hostPort(values.vnc, "--vnc");
	} catch (error) {
		console.error(`gbot: ${(error as Error).message}`);
		return 2;
	}
	const server = await startViewServer({
		listen,
		vnc,
		control: values.control,
		token: process.env.GBOT_VIEW_TOKEN || undefined,
		onLog: (line) => console.error(`gbot: ${line}`),
	});
	const any = listen.host === "0.0.0.0" || listen.host === "::";
	const links = any ? lanAddresses().map((address) => viewUrl(address, server.port, server.token)) : [];
	console.log(
		`gbot: showing the screen at ${vnc.host}:${vnc.port}, ${values.control ? "with control" : "view only"}.`,
	);
	for (const link of links.length > 0 ? links : [server.url]) console.log(`open ${link}`);
	if (!(await reachable(vnc))) {
		console.error(
			`gbot: nothing answers at ${vnc.host}:${vnc.port} yet. Start an agent on the desktop image ` +
				`(firecrackerComputer({ image: "desktop" })); the page shows its screen once it is up.`,
		);
	}
	console.error("gbot: Ctrl-C to stop.");
	await new Promise<void>((done) => {
		process.once("SIGINT", done);
		process.once("SIGTERM", done);
	});
	await server.close();
	return 0;
}

function hostPort(value: string, flag: string): HostPort {
	const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
	const port = Number(match?.[3]);
	if (match === null || !Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`${flag} wants host:port, such as 127.0.0.1:6080, not ${JSON.stringify(value)}`);
	}
	return { host: match[1] ?? match[2] ?? "", port };
}

/** This machine's IPv4 addresses that other machines can reach, skipping loopback and gbot's own tap devices. */
function lanAddresses(): string[] {
	return Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
		name.startsWith("gbot-tap")
			? []
			: (addresses ?? []).filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address),
	);
}

function reachable(target: HostPort): Promise<boolean> {
	return new Promise((done) => {
		const socket = connect(target.port, target.host);
		socket.setTimeout(1000);
		socket.once("connect", () => {
			socket.destroy();
			done(true);
		});
		socket.once("timeout", () => {
			socket.destroy();
			done(false);
		});
		socket.once("error", () => done(false));
	});
}

/** Imported only by `chat`, so that `view` does not print Node's warning that SQLite is experimental. */
async function openSqlite(path: string) {
	const { openNodeSqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite/node");
	return await openNodeSqliteStorage(path);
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
