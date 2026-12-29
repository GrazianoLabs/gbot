#!/usr/bin/env node
// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// gbot command line.
//
//   node packages/server/src/cli.ts serve [--config <file>] [--data <dir>] [--faux]
//   node packages/server/src/cli.ts chat [<agent-module>] [--config <file>] [--agent <name>] [--data <dir>] [--faux]
//   node packages/server/src/cli.ts view [--listen <host:port>] [--vnc <host:port>] [--control]
//   node packages/server/src/cli.ts attach [--url <url>] [--token <token>] [--agent <name>] [--chat <id>] [--config <file>] [--activity] [--again <command>]
//   node packages/server/src/cli.ts export [--config <file>] [--agent <name>] [--from <rollouts.jsonl>] [--since <date>] [--until <date>] [--no-email-bodies] [--sft [--min-reward <r>] [--max-tokens <n>] | --dpo | --rlvr [--min-reward <r>]] [--unrated clean|judge] [--judge-model <ref>] [--include-model <ids>] [--user <name>] [--exclude-user <names>] [--chat <id>] [--out <file>]
//   node packages/server/src/cli.ts eval run <suite-module> [--k <n>] [--model <id>] [--concurrency <n>] [--only <ids>] [--out <dir>] [--keep] [--faux]
//   node packages/server/src/cli.ts eval report <run-dir>
//   node packages/server/src/cli.ts eval compare <baseline> <run> [--max-drop <share>]
//   node packages/server/src/cli.ts eval chaos <suite-module> [--kills <n>] [--events <n>] [--seed <n>] [--faux] ...
//   node packages/server/src/cli.ts eval gym <suite-module> [--out <file>]
//   node packages/server/src/cli.ts eval capture <turn> [--config <file>] [--agent <name>] [--out <file>]
//   node packages/server/src/cli.ts eval sweep [<suite-module>...] [--replay] --variants <models> [--gate <baseline>:<candidate>] ...
//   node packages/server/src/cli.ts eval replay [--config <file>] [--agent <name>] [--since <date>] [--until <date>] [--variants <models>] [--k <n>] ...
//
// `serve` runs the gbot server for a config file (default ./gbot.config.ts): its agents, their routers and channels,
// and the HTTP and WebSocket API, until Ctrl-C. See "The gbot server" in docs/PROGRAMMERS_MANUAL.md.
//
// `chat` talks to an agent on stdin and stdout: the one <agent-module> exports (its default export, or `agent`), else
// the config file's. Its storage is <dir>/<agent name>.sqlite (default dir: the config's storage, else .data). On start
// it first finishes any input a previous process accepted but never answered, for example because it was killed.
// `--faux` replaces the model with an offline echo model, for trying gbot without an API key.
//
// `view` serves a web page that shows the agent's screen, the desktop image's VNC server, until Ctrl-C. Viewers only
// watch unless `--control` is given. The page's link carries a token: GBOT_VIEW_TOKEN, or a new random one.
//
// `export` writes the agent's turns as NeMo Gym rollout JSONL: from the running server's API when it is up (it owns the
// storage), else from the storage itself. With `--sft`, it writes the turns rewarded at least `--min-reward` (default
// 0.8) as chat-format SFT JSONL instead. See "Exporting rollouts" in docs/PROGRAMMERS_MANUAL.md.
//
// `eval capture` writes a suite file with one case made from a live turn, such as one the owner rated badly. See
// "Feedback and online evaluation" in docs/PROGRAMMERS_MANUAL.md.
//
// `eval` runs an eval suite (the module's default export or `suite`, made with defineSuite()) and writes its results
// under <dir> (default .eval); `eval report` prints a run's report; `eval gym` writes the suite as NeMo Gym input
// JSONL. See "Evaluating agents" in docs/PROGRAMMERS_MANUAL.md.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import {
	type Conversation,
	type ConversationId,
	createRegistry,
	Harness,
	type ModelRef,
} from "@earendil-works/pi-durable";
import type { AgentDefinition } from "@gbot/sdk";
import { AgentHost, type AskResult } from "./agent-host.ts";
import { Approvals, approvalAnswer, requestText } from "./approvals.ts";
import { runAttach } from "./attach.ts";
import { ChatsDoc } from "./chats.ts";
import {
	type AgentConfig,
	agentConfigs,
	CONFIG_FILE,
	configuredAgent,
	configuredCompaction,
	configuredComputer,
	configuredMcp,
	configuredMemory,
	loadConfig,
	type ResolvedConfig,
	resolveConfig,
} from "./config.ts";
import { Delivery } from "./delivery.ts";
import { address } from "./email.ts";
import { gymLines, runSuite, type Suite, type SuiteSummary } from "./eval.ts";
import { captureCase, findTurn } from "./eval-capture.ts";
import { runChaos } from "./eval-chaos.ts";
import { compareSummaries, loadSummary, resolveVariant, runVariants } from "./eval-compare.ts";
import { firecrackerMachine } from "./eval-machines.ts";
import { replaySuite } from "./eval-replay.ts";
import { runSweep } from "./eval-sweep.ts";
import { DEFAULT_ONLINE_RUBRIC, Feedback, type TurnRef, thumbs } from "./feedback.ts";
import { routeJobs } from "./generation-routing.ts";
import { Helpers } from "./helpers.ts";
import { DEFAULT_JUDGE_MODEL, judgeUnrated } from "./judges.ts";
import { compilePolicy, scopedModels } from "./model-policy.ts";
import { checkModels, gbotModels, parseModelRef } from "./providers.ts";
import { Reviewer } from "./review.ts";
import {
	type ChatConversation,
	exportAgentRollouts,
	preferencePairs,
	type Rollout,
	rlvrTasks,
	rolloutLines,
	sftExamples,
	trainingRollouts,
	trainingStats,
	type UserConversation,
} from "./rollouts.ts";
import { Outbox } from "./router.ts";
import { Routines } from "./routines.ts";
import { Secrets } from "./secrets.ts";
import { SendEmail } from "./send-email.ts";
import { agentStorageName, configuredModels, echoModels, hostPort, openAgentStorage, startGbot } from "./serve.ts";
import { Users, UsersDoc } from "./users.ts";
import { VERSION } from "./version.ts";
import { type HostPort, startViewServer, viewUrl } from "./view.ts";

const USAGE = `usage: gbot serve [--config <file>] [--data <dir>] [--faux]
       gbot chat [<agent-module>] [--config <file>] [--agent <name>] [--data <dir>] [--faux]
       gbot view [--listen <host:port>] [--vnc <host:port>] [--control]
       gbot attach [--url <url>] [--token <token>] [--agent <name>] [--chat <id>] [--config <file>] [--activity] [--again <command>]
       gbot export [--config <file>] [--agent <name>] [--from <rollouts.jsonl>] [--since <date>] [--until <date>]
                   [--no-email-bodies] [--sft [--min-reward <r>] [--max-tokens <n>] | --dpo | --rlvr [--min-reward <r>]] [--unrated clean|judge] [--judge-model <ref>] [--include-model <ids>] [--user <name>] [--exclude-user <names>] [--chat <id>] [--out <file>]
       gbot eval run <suite-module> [--k <n>] [--model <id>] [--variants <names>] [--concurrency <n>] [--only <ids>]
                     [--out <dir>] [--keep] [--faux] [--baseline <file>] [--save-baseline <file>] [--max-drop <share>]
       gbot eval report <run-dir>
       gbot eval compare <baseline> <run> [--max-drop <share>]
       gbot eval chaos <suite-module> [--kills <n>] [--events <n>] [--seed <n>] [--k <n>] [--only <ids>] [--out <dir>] [--faux]
       gbot eval gym <suite-module> [--out <file>]
       gbot eval capture <turn> [--config <file>] [--agent <name>] [--out <file>]
       gbot eval sweep [<suite-module>...] [--replay] --variants <models> [--gate <baseline>:<candidate>]
                       [--max-drop <share>] [--before-variant <command>] [--k <n>] [--concurrency <n>]
                       [--out <dir>] [--faux]
       gbot eval replay [--config <file>] [--agent <name>] [--from <rollouts.jsonl>] [--since <date>] [--until <date>] [--user <name>]
                        [--model <id> | --variants <models>] [--k <n>] [--context <n>] [--max-cases <n>]
                        [--judge-model <ref>] [--world] [--machine local|firecracker] [--concurrency <n>] [--out <dir>]

  serve                run the gbot server for the config file until Ctrl-C: its agents and the HTTP and WebSocket API
  --config <file>      the config file (default ./${CONFIG_FILE}); it exports defineConfig({ agent, ... }) or
                       defineConfig({ agents: [...] })
  --faux               offline echo model instead of Claude; otherwise ANTHROPIC_API_KEY must be set
                       the API's token is http.token, else GBOT_TOKEN, else new each time (and printed)

  chat [<agent-module>] talk to an agent on stdin: the module's (default export or \`agent\`), else the config's
  --agent <name>       which of the config's agents (default: the first)
  --data <dir>         storage directory; the agent lives in <dir>/<name>.sqlite (default: the config's, else .data)
                       in chat, /good or /bad (with an optional note) rates the last answer

  attach               follow a running server's agent in the terminal: its answer as it streams, approvals waiting,
                       a spinner while it works; a message sent while it works joins the running turn, Esc interrupts
                       it, a key answers the oldest request (y approve, n deny, t allow its tool for this task, a
                       always allow it, Y approve all), /new starts a chat of its own and /chats switches between
                       chats, Ctrl+D leaves (the agent keeps running)
  --url <url>          the server (default GBOT_URL, else the config's http.listen, else http://127.0.0.1:8080)
  --token <token>      the server's token or a user's (default GBOT_TOKEN, else the config's http.token)
  --activity           also show each tool call and its result (/activity toggles it while attached)
  --chat <id>          follow this chat instead of the main one (GET /v1/chats lists them)
  --again <command>    what leaving prints as the command to attach again (default gbot attach), for a wrapper

  view                 serve a page that shows the agent's screen, until Ctrl-C
  --listen <host:port> where the page listens (default 127.0.0.1:6080; 0.0.0.0:6080 for other machines)
  --vnc <host:port>    the desktop's VNC server (default 172.16.0.2:5900, the desktop VM)
  --control            let viewers use the mouse and keyboard; by default they only watch
                       the link's token is GBOT_VIEW_TOKEN if set, else new each time

  export               write the agent's turns as NeMo Gym rollout JSONL (stdout unless --out); asks the running
                       server (token: http.token, else GBOT_TOKEN), else reads the storage while the server is stopped
  --since, --until     only turns whose input arrived in [since, until): a date or an ISO time
  --no-email-bodies    replace the bodies of emails the agent received or sent with send_email
  --sft                write the turns rewarded at least --min-reward (default 0.8) as chat-format SFT JSONL
  --dpo                write preference pairs (a turn rewarded >= 0.8 against one <= 0.5 for the same request) as
                       DPO JSONL
  --rlvr               write RLVR tasks: each step of a verified turn (rewarded at least --min-reward, default 1) as
                       a prompt and the tool call or answer a completion is checked against (training/python/rlvr.py)
  --include-model <ids>  with --sft, --dpo or --rlvr: also keep turns these Claude models wrote (left out by default, since
                       Anthropic's terms limit training other models on Claude's outputs); comma-separated IDs or
                       patterns such as claude-*
  --unrated <how>      with --sft, --dpo or --rlvr, for turns no one rated: clean (--sft only) keeps those that ended with an
                       answer and no errors; judge scores them with an LLM judge first (the config's feedback.judge
                       rubric, else the default one)
  --judge-model <ref>  the judge for --unrated judge (default: the config's feedback.judge.model, else
                       claude-sonnet-5-5); provider/id for other providers
  --max-tokens <n>     with --sft: leave out examples longer than about n tokens (4 characters a token)
  --from <file>        read rollouts from a JSONL file, such as an eval run's rollouts.jsonl, instead of an agent
  --user <name>        only the turns of this user's conversation, for an agent with users
  --exclude-user <names>  leave out these users' turns (comma-separated), such as someone who opted out of training
  --chat <id>          only one chat's turns: main, or a chat's ID (GET /v1/chats lists them)
  --out <file>         write to a file instead of stdout

  eval run             run an eval suite (the module's default export or \`suite\`) and write results.jsonl,
                       rollouts.jsonl, summary.json and report.md to a new directory under --out (default .eval)
  --k <n>              samples per case (default: the suite's, else 1)
  --model <id>         run on this model instead of the agent's: a Claude ID such as claude-sonnet-5-5, or
                       <provider>/<id> such as openai/gpt-5.4-mini; your own servers from gbot.config.ts providers
  --variants <names>   run once per comma-separated variant, side by side: the suite's \`variants\`, or models such
                       as claude-sonnet-5-5 or <provider>/<model>; writes matrix.md
  --baseline <file>    compare with a saved summary (a summary.json or a run directory) and exit 1 on a drop
  --save-baseline <f>  write this run's summary.json to <f>, to commit as the baseline
  --max-drop <share>   the largest drop in mean reward or pass rate that still passes (default 0.05)
  --concurrency <n>    samples at once (default: the suite's, else 4)
  --only <ids>         only these comma-separated case IDs or tags
  --keep               keep each sample's storage and working directory
  --faux               the suite module's \`fauxModels()\` if it exports one, else the offline echo model
  eval report <dir>    print a run's report
  eval compare         compare a run (directory or summary.json) with a baseline; exit 1 on a drop
  eval chaos           a durability eval: run each sample in a process killed --kills times (default 3) at random
                       events (commits and recorded effects, from 1 to --events, default 30), restarted until it
                       finishes, then graded; --seed repeats the kill points
  eval gym             write the suite's cases as NeMo Gym input JSONL (stdout unless --out)
  eval capture <turn>  write a suite file (stdout unless --out) with one case made from a live turn: its index, a
                       message ID such as telegram:4711, or entry:<id>
  eval replay          answer the agent's live turns again (owner messages after --context earlier ones, default 2)
                       on the agent's model, --model, or each of --variants (such as
                       claude-sonnet-5-5,openai/gpt-5.4-mini,xai/grok-4.3), judged by --judge-model (default: the
                       config's feedback.judge.model, else claude-sonnet-5-5); then gbot export --from
                       <run>/rollouts.jsonl --sft makes training data. --max-cases keeps the newest; --world hosts
                       each sample as gbot serve would, with fake email and Telegram; an agent with its own computer
                       needs --machine firecracker (a clean microVM per sample) or --machine local; --from reads
                       the live turns from a file written by gbot export instead of the server
  eval sweep           run each suite (and with --replay, the replay of the agent's live turns, chosen as for eval
                       replay) on each of --variants, and write one report (sweep.md); --gate base:candidate fails
                       (exit 1) when the candidate's mean reward or pass rate falls more than --max-drop (default
                       0.05) below the baseline's on any suite; --before-variant runs a shell command before each
                       variant ({variant} is its name), such as training/round.sh serve-variant {variant} --yes

  -h, --help           show this text
  -v, --version        print gbot's version`;

async function main(argv: string[]): Promise<number> {
	let parsed: ReturnType<typeof parseCli>;
	try {
		parsed = parseCli(argv);
	} catch (error) {
		console.error(`gbot: ${(error as Error).message}\n${USAGE}`);
		return 2;
	}
	const { values, positionals } = parsed;
	if (values.version || positionals[0] === "version") {
		console.log(`gbot ${VERSION}`);
		return 0;
	}
	if (values.help || positionals[0] === "help") {
		console.log(USAGE);
		return 0;
	}
	const [command, modulePath] = positionals;
	try {
		if (command === "view" && positionals.length === 1) return await view(values);
		if (command === "attach" && positionals.length === 1) return await attach(values);
		if (command === "serve" && positionals.length === 1) return await serve(values);
		if (command === "chat" && positionals.length <= 2) return await chat(modulePath, values);
		if (command === "export" && positionals.length === 1) return await exportCommand(values);
		if (command === "eval" && positionals[1] === "compare" && positionals.length === 4)
			return await compareCommand(positionals[2] as string, positionals[3] as string, values);
		if (command === "eval" && positionals[1] === "sweep") return await sweepCommand(positionals.slice(2), values);
		if (command === "eval" && positionals[1] === "replay" && positionals.length === 2)
			return await evalCommand("replay", undefined, values);
		if (command === "eval" && positionals[1] === "capture" && positionals.length === 3)
			return await captureCommand(positionals[2] as string, values);
		if (command === "eval" && positionals.length === 3)
			return await evalCommand(positionals[1], positionals[2], values);
	} catch (error) {
		console.error(`gbot: ${(error as Error).message}`);
		return 1;
	}
	console.error(USAGE);
	return 2;
}

type Values = ReturnType<typeof parseCli>["values"];

/** The models to use, and the config with the faux model in place when `--faux` is given. */
async function models(config: ResolvedConfig, values: Values): Promise<{ config: ResolvedConfig; models: Models }> {
	if (values.faux) {
		const echo = echoModels();
		const faux =
			config.agents === undefined
				? { ...config, modelPolicy: undefined, model: echo.model }
				: {
						...config,
						agents: config.agents.map((entry) => ({ ...entry, modelPolicy: undefined, model: echo.model })),
					};
		return { config: faux, models: echo.models };
	}
	try {
		return { config, models: await configuredModels(config, (line) => console.error(`gbot: ${line}`)) };
	} catch (error) {
		throw new Error(`${(error as Error).message}\n(or pass --faux for an offline echo model)`);
	}
}

async function serve(values: Values): Promise<number> {
	let config = await loadConfig(values.config ?? CONFIG_FILE);
	if (values.data !== undefined) config = { ...config, storage: resolve(values.data) };
	const chosen = await models(config, values);
	const tokenGiven = Boolean(chosen.config.http?.token ?? process.env.GBOT_TOKEN);
	// A change to an agent's MCP servers restarts the server here, in place: close it, then start it again.
	let wake: (reason: "stop" | "restart") => void = () => {};
	let serving = chosen.config;
	const start = () =>
		startGbot(serving, {
			models: chosen.models,
			onLog: (line) => console.error(`gbot: ${line}`),
			onReport: (report) =>
				console.error(`gbot: ${report.kind}: ${(report.error as Error)?.message ?? String(report.error)}`),
			restart: () => wake("restart"),
		});
	let gbot = await start();
	const { api } = gbot;
	// The same token after a restart, so the dashboard and clients stay signed in.
	serving = { ...serving, http: { ...serving.http, token: api.token } };
	const names = gbot.agents.map((agent) => agent.name).join(", ");
	console.log(`gbot: ${names} serving on ${api.url}, storage ${chosen.config.storage}`);
	if (!tokenGiven) console.log(`gbot: token ${api.token} (set GBOT_TOKEN to keep one)`);
	console.log(`gbot: dashboard at ${api.url}/dashboard${tokenGiven ? "" : `#token=${api.token}`}`);
	if (gbot.view !== undefined) console.log(`gbot: live view at ${gbot.view.url}`);
	console.error("gbot: Ctrl-C to stop.");
	let stopping = false;
	const stop = () => {
		stopping = true;
		wake("stop");
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	for (;;) {
		const reason = stopping
			? "stop"
			: await new Promise<"stop" | "restart">((done) => {
					wake = done;
				});
		wake = () => {};
		await gbot.close();
		if (reason === "stop" || stopping) break;
		console.error("gbot: restarting to load the agent's MCP servers");
		gbot = await start();
		if (stopping) {
			await gbot.close();
			break;
		}
	}
	return 0;
}

async function chat(modulePath: string | undefined, values: Values): Promise<number> {
	let config: ResolvedConfig;
	if (modulePath !== undefined) {
		config = resolveConfig({ agent: await loadAgent(modulePath), storage: resolve(values.data ?? ".data") });
	} else {
		config = await loadConfig(values.config ?? CONFIG_FILE);
		if (values.data !== undefined) config = { ...config, storage: resolve(values.data) };
	}
	const chosen = await models(config, values);
	config = chosen.config;
	const entries = agentConfigs(config);
	const entry = values.agent === undefined ? entries[0] : entries.find((e) => e.agent.name === values.agent);
	if (entry === undefined) {
		const known = entries.map((e) => e.agent.name).join(", ");
		console.error(`gbot: the config has no agent ${values.agent ?? ""}; it has ${known || "none"}`);
		return 2;
	}
	if (values.agent === undefined && entries.length > 1) {
		console.error(`gbot: the config has several agents; talking to ${entry.agent.name} (--agent <name> picks one)`);
	}
	const compiled = compilePolicy(entry, config.providers, chosen.models);
	const activeModels = scopedModels(chosen.models, compiled.refs);
	const jobs = entry.modelPolicy ? compiled.entry.models : undefined;
	const agent = configuredAgent(compiled.entry);
	await mkdir(config.storage, { recursive: true });
	const storagePath = agentStorageName(config, agent.name);
	const env = configuredComputer(config, entry);
	// The server's extensions too, so routines the server keeps in this storage stay runnable while chat has it.
	const routines = new Routines();
	// Approval requests are printed here, and answered by typing `approve <code>` or `deny <code>`.
	const secrets = entry.secrets === undefined ? undefined : new Secrets({ secrets: entry.secrets });
	const mcp = await configuredMcp(config, entry, (line) => console.error(`gbot: ${line}`), { computer: env, secrets });
	const approvals = new Approvals({
		agent,
		...entry.approvals,
		tools: [...(entry.approvals?.tools ?? []), ...(mcp?.gated ?? [])],
		alwaysAsk: [...(entry.approvals?.alwaysAsk ?? []), ...(mcp?.destructive ?? [])],
	});
	const routeJob = routeJobs(activeModels, entry.modelPolicy);
	const reviewer =
		entry.review === false
			? undefined
			: new Reviewer({
					routeJob,
					model: jobs?.reviewer,
					...entry.review,
					agent,
					approvals,
					onLog: (line) => console.error(`gbot: ${line}`),
				});
	// With email.send, the agent keeps its send_email tool here; what it sends goes out when the server runs again.
	const delivery = new Delivery();
	const memory = configuredMemory(config, entry, approvals);
	const compaction = configuredCompaction(config, entry, undefined, jobs?.compaction, routeJob);
	const outbox = new Outbox();
	const helpers =
		entry.helpers === false
			? undefined
			: new Helpers({
					routed: !!entry.modelPolicy,
					generalModel: jobs?.helpers,
					...entry.helpers,
					agent: agent.name,
					exclude: [outbox.extension, routines.extension],
				});
	const owner =
		entry.users === undefined
			? entry.email?.owners?.[0]
			: Object.values(entry.users).find((user) => user.role === "owner" && user.email?.[0])?.email?.[0];
	const sendEmail =
		entry.email?.send === undefined || owner === undefined
			? undefined
			: new SendEmail({ ...entry.email.send, owner: address(owner), delivery, approvals });
	const host = await AgentHost.open({
		modelPolicy: entry.modelPolicy,
		agent,
		storage: await openAgentStorage(config, agent.name),
		models: activeModels,
		env,
		settings: { compaction: compaction?.settings(agent.model, activeModels) ?? { enabled: false } },
		// Deliveries the server stored wait here for their channel, and go out when the server runs again.
		extensions: [
			outbox.extension,
			routines.extension,
			delivery.extension,
			// Before the approval gates, which wrap the tools installed ahead of them.
			...(mcp === undefined ? [] : [mcp.extension]),
			...(secrets === undefined ? [] : [secrets.extension]),
			approvals.extension,
			...(reviewer === undefined ? [] : [reviewer.extension]),
			...(helpers?.extensions ?? []),
			...(sendEmail === undefined ? [] : [sendEmail.extension]),
			...(memory === undefined ? [] : [memory.extension]),
			...(compaction === undefined ? [] : [compaction.extension]),
		],
	});
	routines.attach(host.harness, host.root);
	approvals.attach(host);
	reviewer?.attach(host);
	helpers?.attach(host);
	delivery.attach(host);
	await sendEmail?.attach(host);
	await memory?.attach(host);
	compaction?.attach(host);
	// `/good` and `/bad` rate the last answer; approvals and corrections count as implicit feedback.
	const feedback =
		entry.feedback === false ? undefined : new Feedback({ ...entry.feedback, judge: undefined, agent: agent.name });
	feedback?.attach(host);
	feedback?.watch({ approvals });
	let lastAnswer: TurnRef | undefined;
	// Lines that arrive while the owner types clear the prompt, print, and draw it again with what was typed so far.
	let lines: Interface | undefined;
	const say = (text: string) => {
		if (lines === undefined || !process.stdin.isTTY) return console.log(text);
		process.stdout.write("\r\x1b[2K");
		console.log(text);
		lines.prompt(true);
	};
	// What the agent sends unasked, such as a reminder a routine fired.
	outbox.subscribe((text) => say(`agent (message)> ${text}`));
	approvals.subscribe((request) =>
		say(`approval> ${requestText(request, "chat")} Or type y, n, t or a to answer the oldest request.`),
	);
	// Helpers' reports reach the agent as inputs of their own: show them indented, and the agent's answer to each.
	helpers?.subscribe((event) => {
		if (event.type === "started") {
			say(`  helper ${event.name}> started (${event.profile})`);
			return;
		}
		say(`  helper ${event.name}> ${event.text.replace(/^\[helper \S+ ([^\]]*)\] ?/, "($1) ")}`);
		if (event.submissionId !== undefined) {
			void host
				.waitForSubmission(event.submissionId as never)
				.then((answer) => say(`agent> ${show(answer)}`))
				.catch(() => undefined);
		}
	});
	console.error(`gbot: ${agent.name} ready, storage ${storagePath}. Type a message; Ctrl-D to quit.`);

	try {
		for (const request of await approvals.list()) {
			if (request.status === "pending") say(`approval> ${requestText(request, "chat")}`);
		}
		// Inputs are answered one at a time while lines keep being read, so an approval can be typed while the agent
		// waits for it.
		let queue: Promise<void> = Promise.resolve();
		const later = (work: () => Promise<void>) => {
			queue = queue.then(work, work);
		};
		later(async () => {
			for (const input of await host.pending()) {
				say(
					`agent (resumed${input.requestId ? ` ${input.requestId}` : ""})> ${show(await host.waitForSubmission(input.submissionId))}`,
				);
			}
		});
		// Without output, a terminal shows neither the prompt nor what is typed.
		lines = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
		lines.setPrompt(process.stdin.isTTY ? "you> " : "");
		// Answers still due after Ctrl-D print without a prompt.
		lines.on("close", () => {
			lines = undefined;
		});
		lines.prompt();
		for await (const line of lines) {
			const text = line.trim();
			// A line of just y, n, t or a answers the oldest request waiting; Y approves them all.
			const waiting = ["y", "n", "t", "a", "Y"].includes(text)
				? (await approvals.list()).filter((request) => request.status === "pending")
				: [];
			const answer =
				waiting[0] === undefined || text === "Y"
					? approvalAnswer(text)
					: {
							code: waiting[0].code,
							decision: ({ y: "approve", n: "deny", t: "task", a: "always" } as const)[
								text as "y" | "n" | "t" | "a"
							],
						};
			const decided =
				answer === undefined ? undefined : await approvals.decide(answer.code, answer.decision, "chat");
			if (text === "Y" && waiting.length > 0) {
				for (const request of waiting) {
					const result = await approvals.decide(request.code, "approve", "chat");
					say(`approval> ${result.ok ? `${result.request.status} ${result.request.code}` : result.reason}`);
				}
			} else if (decided !== undefined && (decided.ok || decided.request !== undefined)) {
				const also = decided.ok ? (decided.also ?? []).map((other) => other.code) : [];
				say(
					`approval> ${decided.ok ? `${decided.request.status} ${decided.request.code}` : decided.reason}` +
						(decided.ok && decided.request.always === true ? `; ${decided.request.tool} always allowed` : "") +
						(decided.ok && decided.request.task === true
							? `; ${decided.request.tool} allowed for this task`
							: "") +
						(also.length > 0 ? `; also approved ${also.join(", ")}` : ""),
				);
			} else if (compaction !== undefined && (text === "/compact" || text.startsWith("/compact "))) {
				const instructions = text.slice("/compact".length).trim();
				await compaction.compact(instructions === "" ? undefined : instructions);
				say("compaction> started; the summary takes effect at the next turn");
			} else if (feedback !== undefined && /^\/(good|bad)(\s|$)/.test(text)) {
				const [word, ...note] = text.split(/\s+/);
				if (lastAnswer === undefined) say("feedback> no answer to rate yet");
				else {
					await feedback.record(lastAnswer, {
						score: thumbs(word as string) as number,
						source: "chat",
						note: note.join(" "),
					});
					say(`feedback> ${word === "/good" ? "thumbs up" : "thumbs down"} on the last answer`);
				}
			} else if (text !== "") {
				const previous = lastAnswer;
				later(async () => {
					if (previous !== undefined) await feedback?.ownerMessage(text, previous);
					const result = await host.ask(text, { requestId: `cli:${randomUUID()}` });
					if (result.status === "done" && result.answerId !== undefined) {
						lastAnswer = { entry: Number(result.answerId) };
					}
					say(`agent> ${show(result)}`);
				});
			}
			lines?.prompt();
		}
		await queue;
	} finally {
		approvals.close();
		memory?.close();
		await host.close();
		await mcp?.close();
		const closable = env as { close?: () => Promise<void> };
		if (typeof closable.close === "function") await closable.close();
	}
	return 0;
}

async function exportCommand(values: Values): Promise<number> {
	const minReward = values["min-reward"] === undefined ? (values.rlvr ? 1 : 0.8) : Number(values["min-reward"]);
	if (!(minReward >= 0 && minReward <= 1)) throw new Error("--min-reward must be from 0 to 1");
	if (values["min-reward"] !== undefined && !values.sft && !values.rlvr)
		throw new Error("--min-reward goes with --sft or --rlvr");
	if ([values.sft, values.dpo, values.rlvr].filter(Boolean).length > 1)
		throw new Error("give one of --sft, --dpo and --rlvr");
	const training = values.sft || values.dpo || values.rlvr;
	if (values["include-model"] !== undefined && !training)
		throw new Error("--include-model goes with --sft, --dpo or --rlvr");
	const unrated = values.unrated;
	if (unrated !== undefined && unrated !== "clean" && unrated !== "judge")
		throw new Error(`--unrated is clean or judge, not ${unrated}`);
	if (unrated !== undefined && !training) throw new Error("--unrated goes with --sft, --dpo or --rlvr");
	if (unrated === "clean" && !values.sft) throw new Error("--unrated clean goes with --sft");
	if (values["judge-model"] !== undefined && unrated !== "judge")
		throw new Error("--judge-model goes with --unrated judge");
	const maxTokens = values["max-tokens"] === undefined ? undefined : Number(values["max-tokens"]);
	if (maxTokens !== undefined && !(Number.isInteger(maxTokens) && maxTokens > 0))
		throw new Error("--max-tokens wants a whole number, 1 or more");
	if (maxTokens !== undefined && !values.sft) throw new Error("--max-tokens goes with --sft");
	const loaded = values.from === undefined ? await loadRollouts(values) : await rolloutsFromFile(values.from);
	if (values.from !== undefined && typeof loaded !== "number") {
		const excluded = values["exclude-user"]?.split(",") ?? [];
		loaded.rollouts = loaded.rollouts.filter(
			(rollout) =>
				(values.user === undefined || rollout.gbot.user === values.user) &&
				(rollout.gbot.user === undefined || !excluded.includes(rollout.gbot.user)) &&
				(values.chat === undefined || (rollout.gbot.chat ?? "main") === values.chat),
		);
	}
	if (typeof loaded === "number") return loaded;
	const { rollouts, skipped, source, name } = loaded;
	const includeModels = (values["include-model"] ?? "")
		.split(",")
		.map((id) => id.trim())
		.filter((id) => id !== "");
	const filtered = training ? trainingRollouts(rollouts, { includeModels }) : { kept: rollouts, leftOut: 0 };
	const { leftOut } = filtered;
	let kept = filtered.kept;
	let judgedNote = "";
	if (unrated === "judge") {
		const judging = await exportJudge(values);
		const result = await judgeUnrated(kept, judging.rubric, judging.models, { model: judging.model });
		kept = result.rollouts;
		judgedNote = `, ${result.judged} unrated turns judged by ${judging.model.modelId} ($${result.costUsd.toFixed(4)})`;
	}
	const lines = (items: readonly unknown[]) => items.map((item) => `${JSON.stringify(item)}\n`).join("");
	const examples = values.sft
		? sftExamples(kept, { minReward, unrated: unrated === "clean" ? "clean" : "skip", maxTokens })
		: [];
	const text = values.sft
		? lines(examples)
		: values.dpo
			? lines(preferencePairs(kept))
			: values.rlvr
				? lines(rlvrTasks(kept, { minReward }))
				: rolloutLines(rollouts);
	const count = text === "" ? 0 : text.trimEnd().split("\n").length;
	if (values.out !== undefined) await writeFile(values.out, text, { mode: 0o600 });
	else process.stdout.write(text);
	const claude = leftOut > 0 ? `, ${leftOut} written by Claude left out (--include-model keeps them)` : "";
	const stats = trainingStats(examples);
	const counts = (record: Record<string, number>) =>
		Object.entries(record)
			.map(([key, n]) => `${key} ${n}`)
			.join(", ");
	const detail =
		stats.examples > 0
			? `; by model: ${counts(stats.models)}; by reward: ${counts(stats.sources)}; tokens median ${stats.tokens.median}, max ${stats.tokens.max}, total ${stats.tokens.total}`
			: "";
	const clean = unrated === "clean" ? " or unrated and clean" : "";
	const what = values.sft
		? `${count} SFT examples (of ${rollouts.length} turns, reward >= ${minReward}${clean}${claude}${judgedNote}${detail})`
		: values.dpo
			? `${count} preference pairs (of ${rollouts.length} turns${claude}${judgedNote})`
			: values.rlvr
				? `${count} RLVR tasks (steps of verified turns, reward >= ${minReward}, of ${rollouts.length} turns${claude}${judgedNote})`
				: `${count} rollouts`;
	console.error(
		`gbot: ${what} of ${name} from ${source}${skipped > 0 ? `, ${skipped} turns without a request left out` : ""}` +
			(values.out === undefined ? "" : `, written to ${values.out}`),
	);
	return 0;
}

/** The judge for `export --unrated judge`: the model and rubric from the flags or the config, and its models. */
async function exportJudge(values: Values) {
	const configFile = resolve(values.config ?? CONFIG_FILE);
	const config = existsSync(configFile) ? await loadConfig(configFile) : undefined;
	const entries = config === undefined ? [] : agentConfigs(config);
	const entry = values.agent === undefined ? entries[0] : entries.find((e) => e.agent.name === values.agent);
	const policyJudge = entry?.modelPolicy
		? compilePolicy(entry, config?.providers).entry.models?.feedbackJudge
		: undefined;
	const feedback = entry?.feedback;
	const settings = feedback === false || feedback === undefined ? undefined : feedback.judge;
	const model =
		values["judge-model"] !== undefined
			? parseModelRef(values["judge-model"])
			: (settings?.model ?? policyJudge ?? DEFAULT_JUDGE_MODEL);
	if (policyJudge && (model.modelId !== policyJudge.modelId || model.provider !== policyJudge.provider))
		throw new Error("Judge override conflicts with modelPolicy");
	const models = await gbotModels({
		providers: config?.providers,
		refs: [model],
		onLog: (line) => console.error(`gbot: ${line}`),
	});
	await checkModels(models, [{ where: "--judge-model", ref: model }]);
	return { model, models, rubric: settings?.rubric ?? DEFAULT_ONLINE_RUBRIC };
}

async function captureCommand(turn: string, values: Values): Promise<number> {
	const configPath = resolve(values.config ?? CONFIG_FILE);
	const loaded = await loadRollouts({ ...values, since: undefined, until: undefined, "no-email-bodies": false });
	if (typeof loaded === "number") return loaded;
	const rollout = findTurn(loaded.rollouts, turn);
	if (rollout === undefined) {
		console.error(`gbot: ${loaded.name} has no turn ${turn} (give its index, a message ID, or entry:<id>)`);
		return 1;
	}
	const from = values.out === undefined ? process.cwd() : dirname(resolve(values.out));
	let configImport = relative(from, configPath).split(sep).join("/");
	if (!configImport.startsWith(".")) configImport = `./${configImport}`;
	const text = captureCase(rollout, { agent: loaded.name, configImport });
	if (values.out !== undefined) {
		if (existsSync(values.out)) throw new Error(`${values.out} exists; give another --out`);
		await writeFile(values.out, text);
		console.error(`gbot: turn ${rollout.gbot.turn_index} of ${loaded.name} written to ${values.out} as a case`);
	} else process.stdout.write(text);
	return 0;
}

/** `eval replay --from <file>`: rollouts exported earlier, such as by an older server, chosen by time and user. */
async function replayFromFile(path: string, values: Values) {
	const loaded = await rolloutsFromFile(path);
	const time = (value: string | undefined) => (value === undefined ? undefined : new Date(value).getTime());
	const since = time(values.since);
	const until = time(values.until);
	if (Number.isNaN(since) || Number.isNaN(until)) throw new Error("--since and --until take a date or an ISO time");
	loaded.rollouts = loaded.rollouts.filter((rollout) => {
		const at = new Date(rollout.gbot.started_at).getTime();
		return (
			(since === undefined || at >= since) &&
			(until === undefined || at < until) &&
			(values.user === undefined || rollout.gbot.user === values.user) &&
			(values.agent === undefined || rollout.gbot.agent === values.agent)
		);
	});
	return loaded;
}

/** Rollouts from a JSONL file, such as the `rollouts.jsonl` of an eval run. */
async function rolloutsFromFile(
	path: string,
): Promise<{ rollouts: Rollout[]; skipped: number; source: string; name: string }> {
	const text = await readFile(path, "utf8");
	const rollouts = text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line, index) => {
			const rollout = JSON.parse(line) as Rollout;
			if (rollout.schema !== "gbot-rollout/1") throw new Error(`${path}:${index + 1} is not a gbot rollout`);
			return rollout;
		});
	const names = [...new Set(rollouts.map((rollout) => rollout.gbot.agent))];
	return { rollouts, skipped: 0, source: path, name: names.join(", ") || "no agent" };
}

/** The agent's rollouts: from the running server when it is up, else from the storage. */
async function loadRollouts(
	values: Values,
): Promise<{ rollouts: Rollout[]; skipped: number; source: string; name: string } | number> {
	let config = await loadConfig(values.config ?? CONFIG_FILE);
	if (values.data !== undefined) config = { ...config, storage: resolve(values.data) };
	const entries = agentConfigs(config);
	const entry = values.agent === undefined ? entries[0] : entries.find((e) => e.agent.name === values.agent);
	if (entry === undefined) {
		console.error(`gbot: the config has no agent ${values.agent ?? ""}`);
		return 2;
	}
	const name = entry.agent.name;
	const time = (value: string | undefined, flag: string) => {
		if (value === undefined) return undefined;
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) throw new Error(`${flag} must be a date or an ISO time, not ${value}`);
		return date;
	};
	const since = time(values.since, "--since");
	const until = time(values.until, "--until");
	const dropEmailBodies = values["no-email-bodies"];

	let rollouts: Rollout[];
	let skipped: number;
	let source: string;
	// The server owns the storage while it runs, so ask it first.
	const listen = hostPort(config.http?.listen ?? "127.0.0.1:8080", "http.listen");
	const host = listen.host === "0.0.0.0" ? "127.0.0.1" : listen.host;
	const query = new URLSearchParams({
		...(since === undefined ? {} : { since: since.toISOString() }),
		...(until === undefined ? {} : { until: until.toISOString() }),
		...(dropEmailBodies ? { email_bodies: "drop" } : {}),
		...(values.user === undefined ? {} : { user: values.user }),
		...(values["exclude-user"] === undefined ? {} : { exclude_user: values["exclude-user"] }),
		...(values.chat === undefined ? {} : { chat: values.chat }),
	});
	const path = config.agents === undefined ? "/v1/rollouts" : `/v1/agents/${encodeURIComponent(name)}/rollouts`;
	const token = config.http?.token ?? process.env.GBOT_TOKEN;
	const response = await fetch(`http://${host}:${listen.port}${path}?${query}`, {
		headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
	}).catch(() => undefined);
	if (response !== undefined) {
		if (!response.ok) {
			console.error(
				`gbot: the server at ${host}:${listen.port} answered ${response.status}: ${await response.text()}`,
			);
			return 1;
		}
		const text = await response.text();
		rollouts = text
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => JSON.parse(line) as Rollout);
		skipped = Number(response.headers.get("x-gbot-skipped") ?? 0);
		source = `the server at ${host}:${listen.port}`;
	} else {
		const storagePath = agentStorageName(config, name);
		if (config.postgres === undefined && !existsSync(storagePath)) {
			console.error(`gbot: no server at ${host}:${listen.port} and no storage at ${storagePath}`);
			return 1;
		}
		// Opened without scheduling: nothing runs, the history is only read.
		const harness = await Harness.open(
			await openAgentStorage(config, name),
			{
				models: createModels(),
				registry: createRegistry(),
			},
			BACKGROUND_CONTEXT,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT);
			const result = await exportAgentRollouts(harness, root, {
				agent: name,
				since,
				until,
				dropEmailBodies,
				...(entry.users === undefined ? {} : { users: await storedUsers(harness, root, entry) }),
				...(values.user === undefined ? {} : { user: values.user }),
				...(values["exclude-user"] === undefined ? {} : { excludeUsers: values["exclude-user"].split(",") }),
				chats: await storedChats(
					harness,
					entry.users === undefined ? undefined : new Users(entry.users, entry.roles),
				),
				...(values.chat === undefined ? {} : { chat: values.chat }),
			});
			rollouts = result.rollouts;
			skipped = result.skipped;
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
		source = storagePath;
	}
	return { rollouts, skipped, source, name };
}

/** The chats beside the main one as the storage keeps them: with `users`, the first owner's. */
async function storedChats(harness: Harness, users: Users | undefined): Promise<ChatConversation[]> {
	const stored = (await harness.snapshot(ChatsDoc, BACKGROUND_CONTEXT))?.chats ?? {};
	const result: ChatConversation[] = [];
	for (const [chat, { conversation: id }] of Object.entries(stored)) {
		const conversation = await harness.conversation(id as unknown as ConversationId, BACKGROUND_CONTEXT);
		if (conversation !== undefined)
			result.push({ chat, conversation, ...(users === undefined ? {} : { user: users.primary.name }) });
	}
	return result;
}

/** Each user's conversation as the storage keeps it, the first owner's (the root) first. */
async function storedUsers(harness: Harness, root: Conversation, entry: AgentConfig): Promise<UserConversation[]> {
	const users = new Users(entry.users ?? {}, entry.roles);
	const stored = (await harness.snapshot(UsersDoc, BACKGROUND_CONTEXT))?.conversations ?? {};
	const result: UserConversation[] = [{ user: users.primary.name, conversation: root }];
	for (const user of users.list) {
		const id = stored[user.name];
		if (user === users.primary || id === undefined) continue;
		const conversation = await harness.conversation(id as unknown as ConversationId, BACKGROUND_CONTEXT);
		if (conversation !== undefined) result.push({ user: user.name, conversation });
	}
	return result;
}

function parseCli(argv: string[]) {
	return parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			config: { type: "string" },
			agent: { type: "string" },
			data: { type: "string" },
			activity: { type: "boolean", default: false },
			faux: { type: "boolean", default: false },
			listen: { type: "string", default: "127.0.0.1:6080" },
			vnc: { type: "string", default: "172.16.0.2:5900" },
			control: { type: "boolean", default: false },
			since: { type: "string" },
			until: { type: "string" },
			out: { type: "string" },
			"no-email-bodies": { type: "boolean", default: false },
			k: { type: "string" },
			model: { type: "string" },
			concurrency: { type: "string" },
			only: { type: "string" },
			keep: { type: "boolean", default: false },
			variants: { type: "string" },
			baseline: { type: "string" },
			"save-baseline": { type: "string" },
			"max-drop": { type: "string" },
			sft: { type: "boolean", default: false },
			dpo: { type: "boolean", default: false },
			rlvr: { type: "boolean", default: false },
			"include-model": { type: "string" },
			user: { type: "string" },
			"exclude-user": { type: "string" },
			chat: { type: "string" },
			again: { type: "string" },
			from: { type: "string" },
			"min-reward": { type: "string" },
			context: { type: "string" },
			"max-cases": { type: "string" },
			machine: { type: "string" },
			world: { type: "boolean", default: false },
			replay: { type: "boolean", default: false },
			gate: { type: "string" },
			"before-variant": { type: "string" },
			"max-tokens": { type: "string" },
			unrated: { type: "string" },
			"judge-model": { type: "string" },
			kills: { type: "string" },
			events: { type: "string" },
			seed: { type: "string" },
			url: { type: "string" },
			token: { type: "string" },
			help: { type: "boolean", short: "h", default: false },
			version: { type: "boolean", short: "v", default: false },
		},
	});
}

/** `gbot attach`: where the server is from the flags, the environment, or the config file when there is one. */
async function attach(values: Values): Promise<number> {
	const configFile = values.config ?? CONFIG_FILE;
	const config =
		values.config !== undefined || existsSync(resolve(configFile)) ? await loadConfig(configFile) : undefined;
	let url = values.url ?? process.env.GBOT_URL;
	if (url === undefined) {
		const listen = hostPort(config?.http?.listen ?? "127.0.0.1:8080", "http.listen");
		const host = listen.host === "0.0.0.0" || listen.host === "::" ? "127.0.0.1" : listen.host;
		url = `http://${host.includes(":") ? `[${host}]` : host}:${listen.port}`;
	}
	const token = values.token ?? process.env.GBOT_TOKEN ?? config?.http?.token;
	if (token === undefined) {
		console.error("gbot: attach needs the server's token: --token, GBOT_TOKEN, or http.token in the config");
		return 2;
	}
	if (!process.stdin.isTTY) {
		console.error("gbot: attach needs a terminal");
		return 2;
	}
	return await runAttach({
		url,
		token,
		activity: values.activity,
		...(values.agent === undefined ? {} : { agent: values.agent }),
		...(values.chat === undefined ? {} : { chat: values.chat }),
		...(values.again === undefined ? {} : { again: values.again }),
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

async function evalCommand(sub: string | undefined, target: string | undefined, values: Values): Promise<number> {
	if (target === undefined && sub !== "replay") return 2;
	if (sub === "report") {
		console.log((await readFile(join(resolve(target as string), "report.md"), "utf8")).trimEnd());
		return 0;
	}
	if (sub === "chaos") return await chaosCommand(target as string, values);
	if (sub !== "run" && sub !== "gym" && sub !== "replay") return 2;
	let module: {
		default?: Suite;
		suite?: Suite;
		fauxModels?: () => { models: Models; model?: { provider: string; modelId: string } };
	};
	let replayRefs: ModelRef[] | undefined;
	let replayScope: ModelRef[] = [];
	if (sub === "replay") {
		const replay = await replayFromValues(values);
		if (typeof replay === "number") return replay;
		module = { default: replay.suite };
		replayRefs = replay.refs;
		replayScope = replay.scope;
	} else module = (await import(pathToFileURL(resolve(target as string)).href)) as typeof module;
	const suite = module.default ?? module.suite;
	if (suite === undefined || typeof suite.name !== "string" || !Array.isArray(suite.cases)) {
		throw new Error(`${target} must export a suite made with defineSuite(), as default or as \`suite\``);
	}
	if (sub === "gym") {
		const text = gymLines(suite);
		if (values.out === undefined) process.stdout.write(text);
		else await writeFile(values.out, text);
		return 0;
	}
	const count = (value: string | undefined, flag: string) => {
		if (value === undefined) return undefined;
		const n = Number(value);
		if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} wants a whole number, 1 or more, not ${value}`);
		return n;
	};
	let chosen: { models: Models; model?: { provider: string; modelId: string } };
	if (values.faux) chosen = module.fauxModels?.() ?? echoModels();
	else if (values.model !== undefined && !replayScope.length) {
		// `--model provider/id`, or a bare Claude model ID.
		const model = parseModelRef(values.model);
		// Your own servers come from the `providers` of the config file, when there is one.
		const configFile = resolve(values.config ?? CONFIG_FILE);
		const providers = existsSync(configFile) ? (await loadConfig(configFile)).providers : undefined;
		const models = await gbotModels({ providers, refs: [model], onLog: (line) => console.error(`gbot: ${line}`) });
		await checkModels(models, [{ where: "--model", ref: model }]);
		chosen = { models, model };
	} else if (replayRefs !== undefined) {
		// The agent's model, each variant's and the judge's, from any provider the config names.
		const configFile = resolve(values.config ?? CONFIG_FILE);
		const providers = existsSync(configFile) ? (await loadConfig(configFile)).providers : undefined;
		const refs = [
			...replayRefs,
			...replayScope,
			...(values.model ? [parseModelRef(values.model)] : []),
			...(values.variants ?? "")
				.split(",")
				.map((name) => name.trim())
				.filter((name) => name !== "")
				.map((name) => resolveVariant(suite, name).model)
				.filter((ref): ref is ModelRef => ref !== undefined),
		];
		const models = scopedModels(
			await gbotModels({ providers, refs, onLog: (line) => console.error(`gbot: ${line}`) }),
			replayScope,
		);
		await checkModels(
			models,
			refs.map((ref) => ({ where: "--variants", ref })),
		);
		chosen = { models, ...(values.model ? { model: parseModelRef(values.model) } : {}) };
	} else if (!process.env.ANTHROPIC_API_KEY) {
		console.error("ANTHROPIC_API_KEY is not set. Set it, pass --model <provider>/<id>, or pass --faux.");
		return 2;
	} else {
		chosen = { models: await gbotModels() };
	}
	const maxDrop = share(values["max-drop"]);
	const common = {
		models: chosen.models,
		...(chosen.model === undefined ? {} : { model: chosen.model }),
		k: count(values.k, "--k"),
		concurrency: count(values.concurrency, "--concurrency"),
		...(values.only === undefined ? {} : { only: values.only.split(",").map((id) => id.trim()) }),
		outDir: values.out ?? ".eval",
		keep: values.keep,
		onResult: (result: { status: string; case: string; sample: number; reward: number | null; error?: string }) => {
			const reward = result.reward === null ? "" : ` reward ${result.reward.toFixed(2)}`;
			console.error(
				`${result.status.padEnd(5)} ${result.case} #${result.sample}${reward}${result.error ? ` (${result.error})` : ""}`,
			);
		},
	};
	if (values.variants !== undefined) {
		if (values.baseline !== undefined || values["save-baseline"] !== undefined) {
			throw new Error("--baseline and --save-baseline take one run, not --variants");
		}
		const names = values.variants.split(",").map((name) => name.trim());
		const matrix = await runVariants(suite, names, common);
		console.log(matrix.report.trimEnd());
		console.log(`\nresults: ${matrix.dir}`);
		return 0;
	}
	const run = await runSuite(suite, common);
	const summary: SuiteSummary = run.summary;
	console.log((await readFile(join(run.dir as string, "report.md"), "utf8")).trimEnd());
	console.log(`\nresults: ${run.dir}`);
	if (values["save-baseline"] !== undefined) {
		await writeFile(values["save-baseline"], `${JSON.stringify(summary, null, "\t")}\n`);
		console.log(`baseline saved: ${values["save-baseline"]}`);
	}
	if (values.baseline !== undefined) {
		const comparison = compareSummaries(await loadSummary(values.baseline), summary, { maxDrop });
		console.log(`\n${comparison.report.trimEnd()}`);
		return comparison.ok ? 0 : 1;
	}
	return 0;
}

/**
 * The suite `gbot eval replay` runs: the agent's live turns from the server or its storage (`--since`, `--until`,
 * `--user`), as cases for the config's agent, with the models it needs.
 */
async function replayFromValues(
	values: Values,
): Promise<{ suite: Suite; refs: ModelRef[]; scope: ModelRef[] } | number> {
	const configFile = resolve(values.config ?? CONFIG_FILE);
	const config = await loadConfig(configFile);
	const entries = agentConfigs(config);
	const entry = values.agent === undefined ? entries[0] : entries.find((e) => e.agent.name === values.agent);
	if (entry === undefined) {
		console.error(`gbot: the config has no agent ${values.agent ?? ""}`);
		return 2;
	}
	const compiled = compilePolicy(entry, config.providers);
	const policyJudge = entry.modelPolicy ? compiled.entry.models?.feedbackJudge : undefined;
	const machine = values.machine;
	if (machine !== undefined && machine !== "local" && machine !== "firecracker")
		throw new Error(`--machine is local or firecracker, not ${machine}`);
	if (typeof entry.computer === "function" && machine === undefined) {
		throw new Error(
			`${entry.agent.name} works on its own computer; pass --machine firecracker for a clean microVM per sample, ` +
				"or --machine local to run its tools on this machine",
		);
	}
	const context = values.context === undefined ? undefined : Number(values.context);
	if (context !== undefined && !(Number.isInteger(context) && context >= 0))
		throw new Error("--context wants a whole number, 0 or more");
	const maxCases = values["max-cases"] === undefined ? undefined : Number(values["max-cases"]);
	if (maxCases !== undefined && !(Number.isInteger(maxCases) && maxCases > 0))
		throw new Error("--max-cases wants a whole number, 1 or more");
	const loaded = values.from === undefined ? await loadRollouts(values) : await replayFromFile(values.from, values);
	if (typeof loaded === "number") return loaded;
	const feedback = entry.feedback === false ? undefined : entry.feedback?.judge;
	const judgeModel =
		values["judge-model"] !== undefined
			? parseModelRef(values["judge-model"])
			: (feedback?.model ?? policyJudge ?? DEFAULT_JUDGE_MODEL);
	if (policyJudge && (judgeModel.modelId !== policyJudge.modelId || judgeModel.provider !== policyJudge.provider))
		throw new Error("Judge override conflicts with modelPolicy");
	const agent = configuredAgent(entry);
	const { agent: _agent, computer: _computer, model: _model, modelPolicy: _policy, ...settings } = compiled.entry;
	const suite = replaySuite(loaded.rollouts, {
		agent,
		judgeModel,
		...(feedback?.rubric === undefined ? {} : { rubric: feedback.rubric }),
		...(context === undefined ? {} : { context }),
		...(maxCases === undefined ? {} : { maxCases }),
		...(values.world ? { world: { config: settings } } : {}),
		...(machine === "firecracker" ? { machine: firecrackerMachine() } : {}),
	});
	console.error(`gbot: replaying ${suite.cases.length} live turns of ${loaded.name} from ${loaded.source}`);
	return { suite, refs: [agent.model, judgeModel], scope: compiled.refs };
}

async function sweepCommand(modules: readonly string[], values: Values): Promise<number> {
	const variants = (values.variants ?? "")
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name !== "");
	if (variants.length === 0) throw new Error("eval sweep needs --variants, such as claude-haiku-5-5,local/qwen3.5-9b");
	if (modules.length === 0 && values.replay !== true)
		throw new Error("eval sweep needs suite modules, --replay, or both");
	const suites: Suite[] = [];
	let fauxModels: (() => { models: Models }) | undefined;
	for (const path of modules) {
		const module = (await import(pathToFileURL(resolve(path)).href)) as {
			default?: Suite;
			suite?: Suite;
			fauxModels?: () => { models: Models };
		};
		const suite = module.default ?? module.suite;
		if (suite === undefined || typeof suite.name !== "string" || !Array.isArray(suite.cases)) {
			throw new Error(`${path} must export a suite made with defineSuite(), as default or as \`suite\``);
		}
		suites.push(suite);
		fauxModels ??= module.fauxModels;
	}
	const refs: ModelRef[] = [];
	let replayScope: ModelRef[] = [];
	if (values.replay === true) {
		const replay = await replayFromValues(values);
		if (typeof replay === "number") return replay;
		suites.push(replay.suite);
		replayScope = replay.scope;
		refs.push(replay.refs[1] as ModelRef, ...replayScope);
	}
	let gate: { baseline: string; candidate: string; maxDrop?: number } | undefined;
	if (values.gate !== undefined) {
		// The two variants on either side of a colon; model IDs may hold colons too, so try each one.
		const text = values.gate;
		const at = [...text].findIndex(
			(char, index) =>
				char === ":" && variants.includes(text.slice(0, index)) && variants.includes(text.slice(index + 1)),
		);
		if (at <= 0) throw new Error("--gate is <baseline>:<candidate>, two of the --variants");
		const maxDrop = share(values["max-drop"]);
		gate = {
			baseline: values.gate.slice(0, at),
			candidate: values.gate.slice(at + 1),
			...(maxDrop === undefined ? {} : { maxDrop }),
		};
	}
	let models: Models;
	if (values.faux) models = (fauxModels?.() ?? echoModels()).models;
	else {
		const configFile = resolve(values.config ?? CONFIG_FILE);
		const providers = existsSync(configFile) ? (await loadConfig(configFile)).providers : undefined;
		for (const suite of suites) {
			for (const name of variants) {
				const ref = resolveVariant(suite, name).model;
				if (ref !== undefined) refs.push(ref);
			}
		}
		models = scopedModels(
			await gbotModels({ providers, refs, onLog: (line) => console.error(`gbot: ${line}`) }),
			replayScope,
		);
		await checkModels(
			models,
			refs.map((ref) => ({ where: "--variants", ref })),
		);
	}
	const count = (value: string | undefined, flag: string) => {
		if (value === undefined) return undefined;
		const n = Number(value);
		if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} wants a whole number, 1 or more, not ${value}`);
		return n;
	};
	const sweep = await runSweep(suites, variants, {
		models,
		k: count(values.k, "--k"),
		concurrency: count(values.concurrency, "--concurrency"),
		outDir: values.out ?? ".eval",
		keep: values.keep,
		...(gate === undefined ? {} : { gate }),
		...(values["before-variant"] === undefined
			? {}
			: { beforeVariant: (name: string) => runHook(values["before-variant"] as string, name) }),
		onResult: (result) => {
			const reward = result.reward === null ? "" : ` reward ${result.reward.toFixed(2)}`;
			console.error(
				`${result.status.padEnd(5)} ${result.case} #${result.sample}${reward}${result.error ? ` (${result.error})` : ""}`,
			);
		},
	});
	console.log(sweep.report.trimEnd());
	console.log(`\nresults: ${sweep.dir}`);
	return sweep.ok ? 0 : 1;
}

/** `--before-variant`: a shell command with `{variant}` replaced (also in GBOT_VARIANT); a failure stops the sweep. */
async function runHook(command: string, variant: string): Promise<void> {
	const line = command.replaceAll("{variant}", variant);
	console.error(`gbot: before ${variant}: ${line}`);
	const code = await new Promise<number | null>((done, fail) => {
		const child = spawn(line, {
			shell: true,
			stdio: ["ignore", "inherit", "inherit"],
			env: { ...process.env, GBOT_VARIANT: variant },
		});
		child.on("error", fail);
		child.on("exit", done);
	});
	if (code !== 0) throw new Error(`--before-variant failed for ${variant} (exit ${code})`);
}

async function chaosCommand(target: string, values: Values): Promise<number> {
	const whole = (value: string | undefined, flag: string, least: number) => {
		if (value === undefined) return undefined;
		const n = Number(value);
		if (!Number.isInteger(n) || n < least)
			throw new Error(`${flag} wants a whole number, ${least} or more, not ${value}`);
		return n;
	};
	if (!values.faux && !process.env.ANTHROPIC_API_KEY) {
		console.error("ANTHROPIC_API_KEY is not set. Set it, or pass --faux for an offline model.");
		return 2;
	}
	const run = await runChaos(target, {
		faux: values.faux,
		kills: whole(values.kills, "--kills", 0),
		events: whole(values.events, "--events", 1),
		seed: whole(values.seed, "--seed", 0),
		k: whole(values.k, "--k", 1),
		concurrency: whole(values.concurrency, "--concurrency", 1),
		...(values.model === undefined ? {} : { model: { provider: "anthropic", modelId: values.model } }),
		...(values.only === undefined ? {} : { only: values.only.split(",").map((id) => id.trim()) }),
		outDir: values.out ?? ".eval",
		keep: values.keep,
		onResult: (result) => {
			const kills = result.kills === undefined ? "" : `, ${result.kills} kills`;
			console.error(
				`${result.status.padEnd(5)} ${result.case} #${result.sample}${kills}${result.error ? ` (${result.error})` : ""}`,
			);
		},
	});
	console.log((await readFile(join(run.dir as string, "report.md"), "utf8")).trimEnd());
	console.log(`\nresults: ${run.dir}\nseed: ${run.seed}`);
	return 0;
}

async function compareCommand(baseline: string, current: string, values: Values): Promise<number> {
	const comparison = compareSummaries(await loadSummary(baseline), await loadSummary(current), {
		maxDrop: share(values["max-drop"]),
	});
	console.log(comparison.report.trimEnd());
	return comparison.ok ? 0 : 1;
}

function share(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const n = Number(value);
	if (!(n >= 0 && n <= 1)) throw new Error(`--max-drop wants a share from 0 to 1, such as 0.05, not ${value}`);
	return n;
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
	if (result.status === "done") return result.text;
	return `[unanswered: ${result.reason}${result.detail === undefined ? "" : ` (${result.detail})`}]`;
}

process.exitCode = await main(process.argv.slice(2));
