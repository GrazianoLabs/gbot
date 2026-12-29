// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import type { CompatibleProviderSettings } from "../packages/server/src/index.ts";

const run = promisify(execFile);
const root = join(import.meta.dirname, "..", "examples");

function offlineEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: "1" };
	delete env.ANTHROPIC_API_KEY; // always the faux model in tests
	delete env.GBOT_FC; // and never a real microVM
	delete env.GBOT_CDP; // or a real browser
	return env;
}

async function example(name: string, env: NodeJS.ProcessEnv = {}): Promise<string> {
	const { stdout } = await run(process.execPath, ["src/main.ts"], {
		cwd: join(root, name),
		env: { ...offlineEnv(), ...env },
		timeout: 90_000,
	});
	return stdout;
}

const cliPath = join(root, "..", "packages", "server", "src", "cli.ts");

/** A TCP port nothing listens on right now. */
async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	await new Promise((resolve) => server.close(resolve));
	return port;
}

/** Run the gbot CLI in an example directory, feeding `input` on stdin. */
async function cli(name: string, args: string[], input: string): Promise<string> {
	const proc = spawn(process.execPath, [cliPath, ...args], {
		cwd: join(root, name),
		env: offlineEnv(),
		stdio: ["pipe", "pipe", "inherit"],
	});
	let out = "";
	proc.stdout.on("data", (chunk: Buffer) => {
		out += chunk.toString();
	});
	proc.stdin.end(input);
	const code = await new Promise<number | null>((resolve) => proc.on("close", resolve));
	expect(code).toBe(0);
	return out;
}

describe("examples", () => {
	it("hello-agent answers", async () => {
		expect(await example("hello-agent")).toContain("Hello from a durable agent.");
	});

	it("custom-tool calls its tool and answers from the result", async () => {
		const out = await example("custom-tool");
		expect(out).toContain("tool add(2, 3)");
		expect(out).toContain("2 + 3 = 5");
	});

	it("providers-agent runs on an OpenAI-compatible server and refuses an unknown model", async () => {
		const out = await example("providers-agent", {
			OPENAI_API_KEY: "",
			XAI_API_KEY: "",
			GEMINI_API_KEY: "",
			GBOT_COMPAT_URL: undefined,
		});
		expect(out).toContain("policy: local calculator");
		expect(out.match(/server got .*?model=([\w-]+)/g)?.map((line) => line.split("=")[1])).toEqual([
			"busy",
			"qwen3-14b",
			"busy",
			"qwen3-14b",
		]);
		expect(out).toContain("add executions: 1");
		expect(out).toContain("local (local/busy): 2 + 3 = 5");
		expect(out).toContain("server got /v1/chat/completions model=qwen3-14b");
		expect(out).toContain("local usage today: 4 requests, 240 input tokens");
		expect(out).toContain(
			"local jobs: helpers on local/qwen3-14b, compaction on local/qwen3-14b, reviewer on local/qwen3-14b",
		);
		expect(out).toContain("refused: agent typo: openai has no model gpt-9-mega; try ");
	});

	it("openrouter-routing sends zero data retention and the Auto Router's models, and preserves reported charges", async () => {
		const out = await example("openrouter-routing", { OPENROUTER_API_KEY: "" });
		expect(out).toContain("qwen4 (openrouter-strict/qwen/qwen4-35b-a3b): 2 + 3 = 5; spent $0.0070");
		expect(out).toContain(
			'model=qwen/qwen4-35b-a3b provider={"zdr":true,"data_collection":"deny","require_parameters":true,"allow_fallbacks":false}',
		);
		expect(out).toContain("private (openrouter-private/google/gemini-3.7-flash): 2 + 3 = 5; spent $0.2250");
		expect(out).toContain("light (openrouter-light/openrouter/auto): 2 + 3 = 5; spent $0.0240");
		expect(out).toContain("fast (openrouter-private/openai/gpt-6-luna:nitro): 2 + 3 = 5; spent $0.0300");
		expect(out).toContain('model=google/gemini-3.7-flash provider={"zdr":true,"data_collection":"deny"}');
		expect(out).toContain(
			'model=openrouter/auto plugins=[{"id":"auto-router","allowed_models":["google/gemini-3*-flash*","openai/gpt-6-luna"],"cost_tier":"low"}]',
		);
	});

	it("runs Qwen4 alone offline and rejects live mode without a key", async () => {
		const options = { cwd: join(root, "openrouter-routing"), env: { ...offlineEnv(), OPENROUTER_API_KEY: "" } };
		const { stdout } = await run(process.execPath, ["src/main.ts", "--qwen4"], options);
		expect(stdout.match(/OpenRouter got model=/g)).toHaveLength(1);
		expect(stdout).toContain("OpenRouter got model=qwen/qwen4-35b-a3b");
		await expect(run(process.execPath, ["src/main.ts", "--qwen4", "--live"], options)).rejects.toThrow(
			"--live requires OPENROUTER_API_KEY",
		);
	});

	it("training-export keeps the open model's turns and makes SFT examples and a DPO pair", async () => {
		const out = await example("training-export", { GBOT_COMPAT_URL: undefined });
		expect(out).toContain("qwen3.5-9b: 4 samples, mean reward 0.50");
		expect(out).toContain("training rollouts: 4 kept, 2 written by Claude left out");
		expect(out).toContain("SFT examples: 2");
		expect(out).toContain('chosen "Canberra is the capital of Australia." (1)');
		expect(out).toContain('rejected "It is Sydney." (0)');
	});

	it("users-agent keeps each user in their own conversation and a guest to its tools", async () => {
		const out = await example("users-agent");
		expect(out).toContain("-> 1 message(s) here; my tools: family_calendar, helper, memory_log, memory_profile,");
		expect(out).toContain("-> The tool answered: Saturday: Ann's recital at 4 pm.");
		expect(out).toMatch(
			/ann: Thanks!\n {2}-> 2 message\(s\) here; my tools: family_calendar, helper, memory_log, memory_profile, memory_search,/,
		);
		expect(out).toContain("[error] Tool family_calendar is not available");
		expect(out).toContain("ann reads the routines: 403");
		expect(out).toContain("turns per user: marco 1, ann 2, gus 1");
	});

	it("turn-limits ends a turn that keeps calling tools", async () => {
		const out = await example("turn-limits");
		expect(out).toContain("owner: Please open 2 drawers.\n  -> done: I opened 2 drawer(s) and found no key.");
		expect(out).toContain("-> unanswered: step_limit: the turn made its 3 model requests without a final answer");
		expect(out).toMatch(/Please find the key\.\n.*\n {5}drawers opened: 2\n/);
		expect(out).toContain('the transcript says why: {"reason":"step_limit","limit":3,"steps":3,"toolCalls":3,');
		expect(out).toContain("owner: Never mind. Open 1 drawer.\n  -> done: I opened 1 drawer(s) and found no key.");
	});

	it("live-definition changes a running agent and names each turn's revision", async () => {
		const out = await example("live-definition");
		const revision = (what: string) => new RegExp(`${what}: revision ([0-9a-f]{12})`).exec(out)?.[1];
		const [config, changed] = [revision("at start"), revision("after a restart")];
		expect(config).toBeDefined();
		expect(changed).not.toBe(config);
		const announced = /the new instructions will be revision ([0-9a-f]{12})/.exec(out)?.[1];
		expect(out).toContain(`after PUT: revision ${announced}, label kb-only-1, model faux-small, from the api`);
		expect(out).toMatch(/only from the knowledge base\.\n {5}ran on [0-9a-f]{12} \(kb-only-1\)/);
		expect(out).toMatch(/-> \[faux-large\] my instructions: .*\n {5}ran on [0-9a-f]{12} \(kb-only-2\)/);
		expect(out).toContain("a model that does not exist: agent desk: faux has no model no-such-model");
		expect(out).toContain(`after a restart: revision ${changed}, label kb-only-2, model faux-large, from the api`);
		expect(out).toMatch(new RegExp(`revisions in the rollouts: ${config}, [0-9a-f]{12}, ${changed}`));
		expect(out).toContain(`after DELETE: revision ${config}, model faux-small, from the config`);
		expect(out).toMatch(new RegExp(`owner: Thanks\\.\\n.*\\n {5}ran on ${config}\\n`));
		expect(out).toContain(
			`audit 1: definition.changed by server for staff:maria, ${config} -> ${announced} (kb-only-1)`,
		);
		expect(out).toContain(`audit 3: definition.changed by server for staff:maria, ${changed} -> ${config}\n`);
		expect(out).toContain("the audit trail: 3 events, each chained to the one before: true");
	});

	it("sampling sends an agent's sampling settings and records them for every turn", async () => {
		const out = await example("sampling");
		const start = /at start: revision ([0-9a-f]{12}), sampling \{"temperature":0,"maxTokens":400\}/.exec(out)?.[1];
		const plain = /without settings: revision ([0-9a-f]{12})/.exec(out)?.[1];
		const changed = /after PUT: revision ([0-9a-f]{12}), sampling \{"temperature":0.7\}/.exec(out)?.[1];
		expect(start).toBeDefined();
		expect(new Set([start, plain, changed]).size).toBe(3);
		expect(out).toContain(`-> I was asked with temperature 0 and maxTokens 400.\n     ran on ${start}`);
		expect(out).toContain(`-> I was asked with temperature 0.7 and maxTokens undefined.\n     ran on ${changed}`);
		expect(out).toContain("a temperature of 3: sampling.temperature must be a number from 0 to 2");
		expect(out).toContain(
			"temperature 0 on claude-sonnet-5-5: desk: anthropic/claude-sonnet-5-5 takes no `temperature`",
		);
		expect(out).toContain(
			"temperature 0 on claude-haiku-5-5: desk: anthropic/claude-haiku-5-5 takes no `temperature`",
		);
		expect(out).toContain("thinkingLevel low on claude-sonnet-5-5: accepted");
		expect(out).toContain(`rollout 1: revision ${start}, sampling {"temperature":0,"maxTokens":400}`);
		expect(out).toContain(`rollout 2: revision ${changed}, sampling {"temperature":0.7}`);
		expect(out).toContain('audit 1: definition.changed by config, sampling {"temperature":0,"maxTokens":400}');
		expect(out).toContain('audit 2: definition.changed by server for staff:maria, sampling {"temperature":0.7}');
	});

	it("erase-user removes one customer's conversation from the database file and audits it", async () => {
		const out = await example("erase-user");
		expect(out).toContain("card numbers in the database file: ann's and bob's");
		expect(out).toContain("erased ann's conversation (request): 1 conversation, 2 inputs, 2 logged messages;");
		expect(out).toMatch(
			/erased ann's .* entries and tasks gone: true\nnot erased by gbot: .+\ncard numbers in the database file: bob's\n/,
		);
		expect(out).toContain("ann: Hello again.\n  -> Noted. That is message 1 of this conversation.");
		expect(out).toContain("erasing the first owner: 409");
		expect(out).toContain("erased bob's conversation (retention): 1 conversation, 1 inputs, 1 logged messages;");
		expect(out).toContain("card numbers in the database file: nobody's\naudit 1:");
		expect(out).toContain("audit 1: conversation.erasure_started of ann (request) by server for staff:maria\n");
		expect(out).toContain(
			"audit 2: conversation.erased of ann (request) by server for staff:maria, entries erased: true",
		);
		expect(out).toContain("audit 4: conversation.erased of bob (retention) by retention, entries erased: true");
		expect(out.trimEnd().endsWith("the audit trail: 4 events, chain intact: true, card numbers in it: false")).toBe(
			true,
		);
	});

	it("runtime-users makes, changes and removes users of a running agent and audits it", async () => {
		const out = await example("runtime-users");
		expect(out).toContain("PUT cust-17: 201, guest, budget $2 a day");
		expect(out).toContain("cust-17: Did you get that?\n  -> Noted. That is message 2 of this conversation.");
		expect(out).toContain("cust-18: Hello.\n  -> Noted. That is message 1 of this conversation.");
		expect(out).toContain("users: supervisor (owner, config), cust-17 (guest, api), cust-18 (guest, api)");
		expect(out).toContain("PUT cust-18 again: 200, member");
		expect(out).toContain("PUT supervisor: 409, supervisor is a user of the config file");
		expect(out).toContain(
			"after a restart: supervisor (owner, config), cust-17 (guest, api), cust-18 (member, api)\n" +
				"cust-17: Still there?\n  -> Noted. That is message 3 of this conversation.",
		);
		expect(out).toContain(
			"the card number is in the database file: true\n" +
				"DELETE cust-17: 200, erased 1 conversation (removed), entries gone: true\n" +
				"the card number is in the database file: false\n" +
				"cust-17: Hello again.\n  -> 404 no user cust-17\n" +
				"users: supervisor (owner, config), cust-18 (member, api)\n",
		);
		expect(out).toContain("audit 1: user.created of cust-17 by server for staff:maria");
		expect(out).toContain("audit 3: user.changed of cust-18 by server for staff:maria");
		expect(out).toContain("audit 4: user.removed of cust-17 by server for staff:maria");
		expect(out.trimEnd().endsWith("audit 5: conversation.erased of cust-17 by server for staff:maria")).toBe(true);
	});

	it("user-computers runs each user's tools in an account of their own", async () => {
		const out = await example("user-computers");
		expect(out).toMatch(/marco: Where do you work\?\n {2}-> I work as \S+ in <data>\/machine\/family\/\d+\n/);
		expect(out).toMatch(
			/ann: Where do you work\?\n {2}-> I work as \S+ in <data>\/machine\/family\/home\/gbot-ann\/conversations\/\d+/,
		);
	});

	it("the CLI prints usage for --help", async () => {
		const out = await cli("cli-chat", ["--help"], "");
		expect(out).toContain("usage: gbot serve [--config <file>]");
		expect(out).toContain("gbot chat [<agent-module>]");
		expect(out).toContain("--faux");
		expect(out).toContain("gbot view [--listen <host:port>]");
	});

	it("the CLI prints its version for --version", async () => {
		const out = await cli("cli-chat", ["--version"], "");
		expect(out.trim()).toMatch(/^gbot \d+\.\d+\.\d+$/);
	});

	it("cli-chat answers each line on stdin", async () => {
		const data = await mkdtemp(join(tmpdir(), "gbot-cli-"));
		try {
			const out = await cli("cli-chat", ["chat", "src/agent.ts", "--faux", "--data", data], "hello\nsecond line\n");
			expect(out).toContain("agent> echo: hello");
			expect(out).toContain("agent> echo: second line");
		} finally {
			await rm(data, { recursive: true, force: true });
		}
	});

	// `script` gives chat a terminal, as when you type in one: the prompt and what you type must show.
	it.runIf(process.platform === "linux" && existsSync("/usr/bin/script"))(
		"cli-chat shows the prompt and echoes what is typed in a terminal",
		async () => {
			const data = await mkdtemp(join(tmpdir(), "gbot-cli-"));
			try {
				const command = `'${process.execPath}' '${cliPath}' chat src/agent.ts --faux --data '${data}'`;
				const proc = spawn("script", ["-qfec", command, "/dev/null"], {
					cwd: join(root, "cli-chat"),
					env: offlineEnv(),
					stdio: ["pipe", "pipe", "inherit"],
				});
				let out = "";
				const seen = (text: string) =>
					new Promise<void>((resolve) => {
						const check = () => {
							if (out.includes(text)) {
								proc.stdout.off("data", check);
								resolve();
							}
						};
						proc.stdout.on("data", check);
						check();
					});
				proc.stdout.on("data", (chunk: Buffer) => {
					out += chunk.toString();
				});
				await seen("you> ");
				proc.stdin.write("hello\r");
				await seen("agent> echo: hello");
				proc.stdin.end("\x04");
				await new Promise((resolve) => proc.on("close", resolve));
				// What the terminal shows: no escape codes, and a carriage return starts its line over.
				const screen = stripVTControlCharacters(out)
					.split("\n")
					.map((line) => line.replace(/\r+$/, "").split("\r").at(-1))
					.join("\n");
				expect(screen).toContain("\nyou> hello\nagent> echo: hello\nyou> ");
			} finally {
				await rm(data, { recursive: true, force: true });
			}
		},
	);

	it("crash-recovery finishes a run after the server is killed mid-tool-call", async () => {
		const out = await example("crash-recovery");
		expect(out).toContain("server 1 killed with SIGKILL");
		expect(out).toContain("server 2 found 1 unanswered input(s): deploy-1");
		expect(out).toContain("answer: Done: deployed build 42.");
	});

	it("crash-recovery stops after the kill with --crash, and --recover finishes the run", async () => {
		const step = async (flag: string) =>
			(
				await run(process.execPath, ["src/main.ts", flag], {
					cwd: join(root, "crash-recovery"),
					env: offlineEnv(),
					timeout: 90_000,
				})
			).stdout;
		const crashed = await step("--crash");
		expect(crashed).toContain("stopped before server 2");
		expect(crashed).not.toContain("server 2 found");
		const recovered = await step("--recover");
		expect(recovered).not.toContain("server 1 killed");
		expect(recovered).toContain("server 2 found 1 unanswered input(s): deploy-1");
		expect(recovered).toContain("answer: Done: deployed build 42.");
	});

	it("vm-computer runs the agent's tools on its machine, and saves and restores it", async () => {
		const out = await example("vm-computer");
		expect(out).toContain("machine: testVm");
		expect(out).toContain("The computer printed:\nhello from the agent's computer\nLinux\n");
		expect(out).toContain("address: this machine\n");
		expect(out).toMatch(
			/\[computer\] test-vm: suspending \(asked to suspend\)\n\[computer\] test-vm: saved in \d+ ms\n/,
		);
		expect(out).toContain("suspended: true\n");
		expect(out).toContain("The file still says: hello from the agent's computer");
		expect(out).toContain("[computer] test-vm: stopping (asked to stop)");
	});

	it("coding-agent tests and commits on its machine, and carries on after a restore", async () => {
		const out = await example("coding-agent");
		expect(out).toContain("machine: testVm");
		expect(out).toContain("Tests and history:\n# pass 1\n# fail 0\nAdd sum()\n");
		expect(out).toContain("suspended: true\n");
		expect(out).toContain("Tests and history:\n# pass 2\n# fail 0\nAdd product()\nAdd sum()\n");
	});

	it("desktop-agent uses the shell, browser and screen on one machine, across a save", async () => {
		const out = await example("desktop-agent");
		expect(out).toContain("machine: testVm, fakeDesktop and fakeBrowser");
		expect(out).toMatch(/view: http:\/\/127\.0\.0\.1:\d+\/#[\w-]{22} \(view only\)/);
		expect(out).toContain("agent: I read example.com and saved its title to notes.txt.");
		expect(out).toContain("suspended: true\n");
		expect(out).toContain(
			"agent: Chrome is still on example.com; the screenshot came back as [image]; notes.txt says Example Domain.",
		);
	});

	it("bugfix-agent fixes a failing test, and the program checks the commit", async () => {
		const out = await example("bugfix-agent");
		expect(out).toContain("project: committed, npm test exits 1");
		expect(out).toContain("check: tests pass (# pass 6, # fail 0)");
		expect(out).toContain("check: work tree clean");
		expect(out).toContain("check: commits: Accept seconds with more than one digit <- Parse durations");
		expect(out).toContain("result: fixed");
	});

	it("bugfix-agent with GBOT_DATA keeps its run, and the next run finds the fixed project", async () => {
		const data = await mkdtemp(join(tmpdir(), "gbot-kept-"));
		try {
			const first = await example("bugfix-agent", { GBOT_DATA: data });
			expect(first).toContain("project: committed, npm test exits 1");
			expect(first).toContain(`kept: ${data} (GBOT_DATA)`);
			const second = await example("bugfix-agent", { GBOT_DATA: data });
			expect(second).toContain("project: kept from the last run, npm test exits 0");
			expect(second).toContain("result: fixed");
		} finally {
			await rm(data, { recursive: true, force: true });
		}
	});

	it("research-agent browses for a release and writes a report the program checks", async () => {
		const out = await example("research-agent");
		expect(out).toContain("report.md:\n# Firecracker v1.17.0\n");
		expect(out).toContain("check: report names v1.17.0, expected v1.17.0: match");
	});

	it("signup-agent works a desktop with the mouse and keyboard", async () => {
		const out = await example("signup-agent");
		expect(out).toMatch(/view: http:\/\/127\.0\.0\.1:\d+\/#[\w-]{22} \(view only\)/);
		expect(out).toContain("agent: I filled in the form for Ada Lovelace, weekly, and submitted it.");
		expect(out).toContain("check: 13 actions on the fake desktop (no site offline)");
	});

	it("computer-use runs a batch of actions on a fake desktop", async () => {
		const out = await example("computer-use");
		expect(out).toContain("machine: fakeDesktop");
		expect(out).toContain('action: click "left" 1 [640,62]\naction: type "example.com"\naction: key "Return" 1\n');
		expect(out).toContain("answer: I ran 5 actions and looked at the screen 2 times.");
	});

	it("browser-use searches a fake site by element reference", async () => {
		const out = await example("browser-use");
		expect(out).toContain("browser: fakeBrowser");
		expect(out).toContain(
			'action: form_input target={"type":"ref","ref":"ref_3"} value="durable tasks"\n' +
				'action: left_click target={"type":"ref","ref":"ref_4"}\naction: get_page_text\n',
		);
		expect(out).toContain("answer: The docs say: 1 result. Durable tasks: a task sleeps");
	});

	it("live-view shows the agent's screen to a viewer whose input goes nowhere", async () => {
		const out = await example("live-view");
		expect(out).toMatch(/view: http:\/\/127\.0\.0\.1:\d+\/#[\w-]{22} \(view only\)/);
		expect(out).toContain('viewer: watching "gbot fake desktop", 1280x800');
		expect(out).toMatch(/viewer: saw [1-9]\d* screen updates while the agent worked/);
		expect(out).toContain("vnc: got 0 input events from viewers");
		expect(out).toContain("agent: The pointer is at X=540, Y=62.");
	});

	it("gbot view serves the page until it is stopped", async () => {
		const proc = spawn(process.execPath, [cliPath, "view", "--listen", "127.0.0.1:0", "--vnc", "127.0.0.1:1"], {
			env: { ...offlineEnv(), GBOT_VIEW_TOKEN: "test-token-0123456789" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		proc.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
		});
		proc.stderr.on("data", (chunk: Buffer) => {
			err += chunk.toString();
		});
		const exited = new Promise<number | null>((resolve) => proc.on("close", resolve));
		while (!err.includes("Ctrl-C to stop")) await new Promise((resolve) => setTimeout(resolve, 50));
		expect(out).toContain("gbot: showing the screen at 127.0.0.1:1, view only.");
		expect(err).toContain("nothing answers at 127.0.0.1:1 yet");
		const link = /open (http:\/\/127\.0\.0\.1:\d+\/)#test-token-0123456789/.exec(out)?.[1];
		expect(link).toBeDefined();
		const session = await fetch(`${link}session`, { headers: { Authorization: "Bearer test-token-0123456789" } });
		expect(await session.json()).toEqual({ control: false, vnc: "127.0.0.1:1" });
		proc.kill("SIGINT");
		expect(await exited).toBe(0);
	});

	it("routines runs a config routine, an agent's reminder, and only the latest missed run after downtime", async () => {
		const out = await example("routines");
		expect(out).toContain("stretch (agent) next 2026-03-02T10:30:00.000Z");
		expect(out).toContain("user hears: Morning briefing (scheduled for 2026-03-02 08:00 UTC).");
		expect(out.match(/user hears: Time to stand up and stretch\./g)).toHaveLength(1);
		expect(out).toContain("running 60 min late because the server was down; 1 earlier missed run was skipped");
		expect(out.match(/Morning briefing/g)).toHaveLength(2);
		expect(out).toContain("routines: briefing (config) next 2026-03-05T08:00:00.000Z");
	});

	it("email-agent answers the owner's email as a reply and drops retries, strangers and forgeries", async () => {
		const out = await example("email-agent");
		expect(out).toContain(
			'sendgrid: to owner@example.com, "Re: Quick question" (in reply to <q1@example.com>): "echo: Subject: Quick question\\n\\nWhat is gbot?"',
		);
		expect(out).toContain("email: dropped: eve@evil.example is not an owner");
		expect(out).toContain("email: dropped: mail from owner@example.com passed neither DKIM nor SPF for its domain");
		expect(out).toContain(
			"email: sending failed (attempt 1), retrying in 200 ms: SendGrid answered 503: try again later",
		);
		expect(out).toContain("replies sent: 1");
	});

	it("telegram-agent answers the owner in the chat and drops repeats, strangers and unsigned updates", async () => {
		const out = await example("telegram-agent");
		expect(out).toContain('telegram: sendMessage to chat 1001 (reply to message 10): "echo: What is gbot?"');
		expect(out).toContain("telegram: dropped: user 666 is not an owner");
		expect(out).toContain("webhook 401: no secret, not Telegram");
		expect(out).toContain("messages sent: 1");
	});

	it("telegram-polling answers the owner by polling, and confirms both updates", async () => {
		const out = await example("telegram-polling");
		expect(out).toContain("telegram: deleteWebhook");
		expect(out).toContain('telegram: sendMessage to chat 1001: "echo: Hi!"');
		expect(out).toContain("telegram: dropped: user 666 is not an owner");
		expect(out).toContain("telegram: getUpdates from 502: both updates confirmed");
		expect(out).toContain("messages sent: 1");
	});

	it("mailbox-agent reads a mailbox, answers over SMTP in the thread, and drops strangers and forgeries", async () => {
		const out = await example("mailbox-agent");
		expect(out).toContain(
			'smtp: to you@example.com, "Re: Lunch", in reply to <m1@example.com>: "echo: Subject: Lunch\\r\\n\\r\\nFind me a quiet place for Thursday."',
		);
		expect(out).toContain("email: dropped: eve@evil.example is not an owner");
		expect(out).toContain("is forged (Authentication-Results)");
		expect(out).toContain("imap: message 3 marked read");
		expect(out).toContain("replies sent: 1");
	});

	it("multi-agent serves two agents under their names and routes email by recipient", async () => {
		const out = await example("multi-agent");
		expect(out).toContain('agents: ["assistant","researcher"]');
		expect(out).toContain('http researcher: "echo: Hello researcher"');
		expect(out).toContain(
			"http unscoped 404: this server hosts assistant, researcher: use /v1/agents/<name>/messages",
		);
		expect(out).toContain(
			'sendgrid: from research@agent.example.com, "Re: A question": "echo: Subject: A question\\n\\nWhat do you do?"',
		);
		expect(out).toContain("email: dropped: no agent has the address nobody@agent.example.com");
		expect(out).toContain("replies sent: 1");
	});

	it("multi-agent2 serves mail-assistant and researcher and routes email to each", async () => {
		const out = await example("multi-agent2");
		expect(out).toContain('agents: ["mail-assistant","researcher"]');
		expect(out).toContain('http mail-assistant: "echo: Hello mail-assistant"');
		expect(out).toContain('http researcher: "echo: Hello researcher"');
		expect(out).toContain('sendgrid: from gbot-assistant <bot@agent.example.com>, "Re: A question"');
		expect(out).toContain('sendgrid: from gbot-researcher <research@agent.example.com>, "Re: A question"');
		expect(out).toContain("replies sent: 2");
	});

	it("approval-agent runs a gated tool only after the owner approves, and tells the agent when denied", async () => {
		const out = await example("approval-agent");
		expect(out).toContain("blog-assistant asks to run publish_post.");
		expect(out).toContain("telegram: with buttons Approve | Deny | For this task | Always allow");
		expect(out).toMatch(/request [A-Z0-9]{4}: publish_post, pending; published so far: 0/);
		expect(out).toContain('telegram: the tap shows "Approved"');
		expect(out).toContain('agent: Published "Hello, readers".');
		expect(out).toMatch(/request [A-Z0-9]{4}: denied by api/);
		expect(out).toContain("The owner denied it");
		expect(out).toContain("posts published: 1");
		expect(out).toMatch(/request [A-Z0-9]{4}: approved, always: true; also approved: 1/);
		expect(out).toContain("always allowed: publish_post");
		expect(out).toContain("ran without asking: 1");
		expect(out).toContain("posts published: 4");
		expect(out).toContain("revoked: publish_post; publish_post asks again");
	});

	it("outreach-agent emails an allowlisted address at once and another after the owner's yes", async () => {
		const out = await example("outreach-agent");
		expect(out).toContain('sendgrid: to ann@friends.example.org (cc owner@example.com): "Lunch on Friday?"');
		expect(out).toMatch(/sendgrid: to owner@example.com: "Approval needed \[[A-Z0-9]{4}\]: send_email"/);
		expect(out).toContain('sendgrid: to bob@elsewhere.example (cc owner@example.com): "Lunch on Friday?"');
		expect(out).toContain(
			'sendgrid: to owner@example.com: "Reply from ann@friends.example.org: Re: Lunch on Friday?"',
		);
		expect(out).toContain("email: dropped: eve@stranger.example is not an owner");
		expect(out).toContain("the agent got Ann's reply as untrusted: true");
		expect(out).toContain("recorded: ann@friends.example.org (allowlisted), bob@elsewhere.example (approved)");
	});

	it("skills-agent loads a skill folder, copies it to its computer and runs its script", async () => {
		const out = await example("skills-agent");
		expect(out).toContain(
			"  invoice-review [reference/vat-rates.md, scripts/check-totals.mjs]: Check a supplier invoice",
		);
		expect(out).toContain("  trip-planning [templates/itinerary.md]: Plan a trip");
		expect(out).toContain("  expense-report: Turn a list of receipts");
		expect(out).toContain("  meeting-notes: Write up meeting notes");
		expect(out).toContain("net 515.00, VAT 22% 113.30, total 628.30\nWRONG: total is 638.30, should be 628.30");
		expect(out).toContain(
			"on the agent's computer: invoice.json, skills/invoice-review/SKILL.md, " +
				"skills/invoice-review/reference/vat-rates.md, skills/invoice-review/scripts/check-totals.mjs",
		);
	});

	it("memory-agent remembers its profile and finds its note after a restart", async () => {
		const out = await example("memory-agent");
		expect(out).toContain('stored: profile "The owner is Sam, a nurse in Lisbon, who works night shifts.", notes 1');
		expect(out).toContain("skills: packing-list (Make a packing list for a trip.)");
		expect(out).toContain("  | The owner is Sam, a nurse in Lisbon, who works night shifts.");
		expect(out).toMatch(/note n[0-9a-f]{8}: Passport/);
		expect(out).toContain("Sam's [passport] is in the blue folder, top drawer.");
		expect(out).toContain("# Packing list");
	});

	it("context-agent offloads a long log and compacts a long conversation", async () => {
		const out = await example("context-agent");
		expect(out).toContain("compaction: offloaded 27036 bytes of fetch_logs output as <id>");
		expect(out).toContain("agent: One error: 438: 09:43:42 web-3 ERROR upstream payments.internal timed out");
		expect(out).toMatch(/compaction: summarized \d+ messages with faux-summary/);
		expect(out).toContain("compacted: true");
		expect(out).toContain("the model sees a summary: true");
		expect(out).toContain("the model sees note 1 word for word: false");
		expect(out).toContain("the model sees note 16 word for word: true");
		expect(out).toContain("storage keeps note 1: true");
		expect(out).toContain("agent: web-3 is in rack C; it logged the payments timeout.");
	});

	it("vm-mcp runs an MCP server on the agent's machine, with only the secrets it names, again after a save", async () => {
		const out = await example("vm-mcp");
		const answers = [
			...out.matchAll(
				/The server says: host \S+, user \S+, pid (\d+); given GREETING, NOTES_TOKEN; greeting: hello/g,
			),
		];
		expect(answers).toHaveLength(2);
		expect(answers[0]?.[1]).not.toBe(answers[1]?.[1]);
		expect(out).toContain("saved the machine: true");
	});

	it("mcp-manage adds an MCP server while the agent runs, keeps its key encrypted, and switches it off and on", async () => {
		const out = await example("mcp-manage");
		expect(out).toContain("at start: 0 MCP servers");
		expect(out).toContain(
			'added weather: {"ok":true,"tools":["forecast"]}, connected, tools ["mcp__weather__forecast"]',
		);
		expect(out).toMatch(/kept: env \{"WEATHER_KEY":"\$\{MCP_WEATHER_WEATHER_KEY\}"\}/);
		expect(out).toContain("agent: Vienna tomorrow: 21°C, light wind");
		expect(out).toContain("reloaded weather: connected");
		expect(out).toContain("disabled: 0 MCP servers, entry kept: true");
		expect(out).toContain("enabled again: mcp__weather__forecast");
		expect(out).toContain("after removing it: 0 MCP servers");
	});

	it("mcp-oauth signs each user in to an OAuth MCP server and calls it as them", async () => {
		const out = await example("mcp-oauth");
		expect(out).toContain("marco's browser: Signed in to accounts for accounts, as marco.");
		expect(out).toContain("after his sign-in: the agent has 1 accounts tool");
		expect(out).toMatch(/marco: Whose account is this\?\n {2}-> signed in as marco/);
		expect(out).toMatch(/ann: Whose account is this\?\n {2}-> ann is not signed in to accounts\. .*<link>/);
		expect(out).toMatch(/ann: And now\?\n {2}-> signed in as ann/);
		expect(out).toContain('signed in: {"accounts":["marco","ann"]}');
	});

	it("mcp-agent uses an MCP server's tools over HTTP and stdio, with approval for writes", async () => {
		const out = await example("mcp-agent");
		expect(out).toContain(
			"tools: mcp__recipes__find_recipe, mcp__recipes__add_to_shopping_list, mcp__pantry__find_recipe",
		);
		expect(out).toContain("need approval: mcp__recipes__add_to_shopping_list");
		expect(out).toContain('<untrusted-mcp-output server="recipes">\npancakes: flour, milk, eggs, butter');
		expect(out).toContain("approval asked: kitchen-assistant asks to run mcp__recipes__add_to_shopping_list.");
		expect(out).toContain("shopping list: flour, milk, eggs, butter");
		expect(out).toContain("agent: From the pantry server: omelette: eggs, butter, cheese");
	});

	it("gbot serve runs the example's config until it is stopped", async () => {
		const data = await mkdtemp(join(tmpdir(), "gbot-serve-"));
		const token = "test-token-0123456789";
		const proc = spawn(process.execPath, [cliPath, "serve", "--faux", "--data", data], {
			cwd: join(root, "http-api"),
			env: { ...offlineEnv(), GBOT_TOKEN: token, GBOT_LISTEN: "127.0.0.1:0" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		proc.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
		});
		proc.stderr.on("data", (chunk: Buffer) => {
			err += chunk.toString();
		});
		const exited = new Promise<number | null>((resolve) => proc.on("close", resolve));
		try {
			while (!err.includes("Ctrl-C to stop") && proc.exitCode === null) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			const url = /serving on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)?.[1];
			expect(url, err).toBeDefined();
			expect(out).not.toContain(token); // a token from the environment is never printed
			const response = await fetch(`${url}/v1/messages`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({ text: "ping", wait: true }),
			});
			expect(await response.json()).toMatchObject({ status: "done", text: "echo: ping" });
			proc.kill("SIGTERM");
			expect(await exited).toBe(0);
		} finally {
			proc.kill("SIGKILL");
			await rm(data, { recursive: true, force: true });
		}
	});

	const onPath = (tool: string) =>
		(process.env.PATH ?? "").split(":").some((dir) => dir !== "" && existsSync(join(dir, tool)));
	const hasTools = onPath("curl") && onPath("jq");
	it.runIf(hasTools)(
		"http-api's smoke.sh passes against gbot serve, twice on the same storage",
		async () => {
			const data = await mkdtemp(join(tmpdir(), "gbot-smoke-"));
			const token = "test-token-0123456789";
			const listen = `127.0.0.1:${await freePort()}`;
			const env = { ...offlineEnv(), GBOT_TOKEN: token, GBOT_LISTEN: listen };
			const proc = spawn(process.execPath, [cliPath, "serve", "--faux", "--data", data], {
				cwd: join(root, "http-api"),
				env,
				stdio: ["ignore", "ignore", "pipe"],
			});
			let err = "";
			proc.stderr.on("data", (chunk: Buffer) => {
				err += chunk.toString();
			});
			try {
				while (!err.includes("Ctrl-C to stop") && proc.exitCode === null) {
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				for (let round = 0; round < 2; round++) {
					const { stdout } = await run("bash", ["smoke.sh"], {
						cwd: join(root, "http-api"),
						env,
						timeout: 60_000,
					});
					expect(stdout).not.toContain("FAIL");
					expect(stdout).toContain("PASS a reused ID with other text is refused");
					// IDs carry the second: a second round in the same second would reuse them.
					await new Promise((resolve) => setTimeout(resolve, 1_100));
				}
			} finally {
				proc.kill("SIGKILL");
				await rm(data, { recursive: true, force: true });
			}
		},
		60_000,
	);

	it("email-agent's gbot.config.ts answers an Inbound Parse post through fake-sendgrid.ts, after an outage", async () => {
		const data = await mkdtemp(join(tmpdir(), "gbot-email-serve-"));
		const sendgridPort = await freePort();
		const listen = `127.0.0.1:${await freePort()}`;
		const secret = "test-inbound-secret-0123";
		const env = {
			...offlineEnv(),
			GBOT_TOKEN: "test-token-0123456789",
			GBOT_LISTEN: listen,
			SENDGRID_API_KEY: "SG.test",
			SENDGRID_API_BASE: `http://127.0.0.1:${sendgridPort}`,
			GBOT_EMAIL_SECRET: secret,
			GBOT_EMAIL_OWNERS: "you@example.com",
		};
		const cwd = join(root, "email-agent");
		const output = (proc: ReturnType<typeof spawn>, stream: "stdout" | "stderr") => {
			const seen = { text: "" };
			proc[stream]?.on("data", (chunk: Buffer) => {
				seen.text += chunk.toString();
			});
			return seen;
		};
		const until = async (done: () => boolean) => {
			const deadline = Date.now() + 30_000;
			while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
		};
		const sendgrid = spawn(process.execPath, ["fake-sendgrid.ts", "--port", String(sendgridPort), "--down", "1"], {
			cwd,
			env,
			stdio: ["ignore", "pipe", "inherit"],
		});
		const server = spawn(process.execPath, [cliPath, "serve", "--faux", "--data", data], {
			cwd,
			env,
			stdio: ["ignore", "ignore", "pipe"],
		});
		const mail = output(sendgrid, "stdout");
		const log = output(server, "stderr");
		try {
			await until(() => mail.text.includes("fake SendGrid on") && log.text.includes("Ctrl-C to stop"));
			const form = new FormData();
			const fields = {
				from: "You <you@example.com>",
				to: "bot@agent.example.com",
				subject: "Lunch",
				text: "Where should we have lunch on Friday?",
				headers: "Message-ID: <lunch-1@example.com>\n",
				envelope: JSON.stringify({ to: ["bot@agent.example.com"], from: "you@example.com" }),
				dkim: "{@example.com : pass}",
				SPF: "pass",
			};
			for (const [name, value] of Object.entries(fields)) form.append(name, value);
			const response = await fetch(`http://${listen}/v1/email/inbound/${secret}`, { method: "POST", body: form });
			expect(response.status).toBe(200);
			// The fake prints the email over several writes: wait for its last line, not only the status.
			await until(
				() =>
					mail.text.includes("202: an email to send") &&
					mail.text.includes("| Where should we have lunch on Friday?") &&
					log.text.includes("email: sending failed (attempt 1)"),
			);
			expect(mail.text).toContain("503: down (0 more), the server will retry");
			expect(mail.text).toContain("subject:     Re: Lunch");
			expect(mail.text).toContain("In-Reply-To: <lunch-1@example.com>");
			expect(mail.text).toContain("| Where should we have lunch on Friday?");
			expect(log.text).toContain("email: sending failed (attempt 1), retrying in 10 s: SendGrid answered 503");
		} finally {
			server.kill("SIGKILL");
			sendgrid.kill("SIGKILL");
			await rm(data, { recursive: true, force: true });
		}
	}, 60_000);

	it("telegram-agent's gbot.config.ts answers a webhook update through fake-telegram.ts, after an outage", async () => {
		const data = await mkdtemp(join(tmpdir(), "gbot-telegram-serve-"));
		const telegramPort = await freePort();
		const listen = `127.0.0.1:${await freePort()}`;
		const secret = "test-webhook-secret-0123";
		const env = {
			...offlineEnv(),
			GBOT_TOKEN: "test-token-0123456789",
			GBOT_LISTEN: listen,
			TELEGRAM_BOT_TOKEN: "123456:test-token",
			TELEGRAM_API_BASE: `http://127.0.0.1:${telegramPort}`,
			GBOT_TELEGRAM_SECRET: secret,
			GBOT_TELEGRAM_OWNERS: "1001",
			GBOT_TELEGRAM_WEBHOOK_URL: "https://gbot.example.com/v1/telegram/webhook",
		};
		const cwd = join(root, "telegram-agent");
		const output = (proc: ReturnType<typeof spawn>, stream: "stdout" | "stderr") => {
			const seen = { text: "" };
			proc[stream]?.on("data", (chunk: Buffer) => {
				seen.text += chunk.toString();
			});
			return seen;
		};
		const until = async (done: () => boolean) => {
			const deadline = Date.now() + 30_000;
			while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
		};
		const telegram = spawn(process.execPath, ["fake-telegram.ts", "--port", String(telegramPort), "--down", "1"], {
			cwd,
			env,
			stdio: ["ignore", "pipe", "inherit"],
		});
		const server = spawn(process.execPath, [cliPath, "serve", "--faux", "--data", data], {
			cwd,
			env,
			stdio: ["ignore", "ignore", "pipe"],
		});
		const bot = output(telegram, "stdout");
		const log = output(server, "stderr");
		try {
			await until(() => bot.text.includes("fake Telegram on") && log.text.includes("Ctrl-C to stop"));
			expect(bot.text).toContain("setWebhook, bot 123456:tes...: https://gbot.example.com/v1/telegram/webhook");
			const update = (headers: Record<string, string>) =>
				fetch(`http://${listen}/v1/telegram/webhook`, {
					method: "POST",
					headers: { "content-type": "application/json", ...headers },
					body: JSON.stringify({
						update_id: 1,
						message: { message_id: 10, from: { id: 1001 }, chat: { id: 1001, type: "private" }, text: "Lunch?" },
					}),
				});
			expect((await update({ "x-telegram-bot-api-secret-token": "wrong-secret-0123456789" })).status).toBe(401);
			expect((await update({ "x-telegram-bot-api-secret-token": secret })).status).toBe(200);
			await until(() => bot.text.includes("| echo: Lunch?"));
			expect(bot.text).toContain("502: down (0 more), the server will retry");
			expect(bot.text).toContain("sendMessage, bot 123456:tes...: message 101 to chat 1001, a reply to message 10");
			expect(bot.text).toContain("buttons: 👍 | 👎");
			expect(log.text).toContain(
				"telegram: sending failed (attempt 1), retrying in 10 s: Telegram sendMessage answered 502",
			);
		} finally {
			server.kill("SIGKILL");
			telegram.kill("SIGKILL");
			await rm(data, { recursive: true, force: true });
		}
	}, 60_000);

	it("rollout-export writes NeMo Gym rollouts, with and without email bodies", async () => {
		const out = await example("rollout-export");
		expect(out).toContain("exported 2 rollouts");
		expect(out).toContain("turn 0 input: message:developer, message:user");
		expect(out).toContain("turn 0 tools include memory_log and send_to_user: true");
		expect(out).toContain("turn 0 output: function_call, function_call_output, message");
		expect(out).toContain(
			'turn 0 reward: null, signals: {"tool_calls":1,"tool_errors":0,"unanswered":false,"error":false}',
		);
		expect(out).toContain("turn 1 channels: email, history items: 4");
		expect(out).toContain("full export has the email body: true");
		expect(out).toContain("redacted export has the email body: false");
		expect(out).toContain("redacted export keeps the subject: true");
	});

	it("helpers-agent delegates to helpers in the background and in the foreground", async () => {
		const out = await example("helpers-agent");
		expect(out).toContain("helper cities started (researcher)");
		expect(out).toContain("helper rivers started (general)");
		expect(out).toContain("agent: Two helpers are on it.");
		expect(out).toContain("helper cities reports: [helper cities finished] Rome.");
		expect(out).toContain("helper rivers reports: [helper rivers finished] The Po.");
		expect(out).toContain("agent to the user: Rome.");
		expect(out).toContain("agent to the user: The Po.");
		expect(out).toContain("agent: 42.");
		// The two background helpers start from one model response, at the same time: either may be listed first.
		expect(out).toMatch(
			/^helpers: (cities \(researcher, idle\), rivers \(general, idle\)|rivers \(general, idle\), cities \(researcher, idle\)), math \(general, idle\)$/m,
		);
		expect(out).toContain("rollout lead/cities: started by the agent's turn 0");
		expect(out).toContain("rollout lead/math: started by the agent's turn 3");
	});

	it("secrets-agent uses a token by placeholder and never shows it", async () => {
		const out = await example("secrets-agent");
		expect(out).toContain('secrets: [{"name":"api","placeholder":"$GBOT_SECRET_API","tools":["bash","api_get"]}]');
		expect(out).toContain('{"user":"marco","seen":"Bearer [secret:api]"}');
		expect(out).toContain('200 {"user":"marco","seen":"Bearer [secret:api]"}');
		expect(out).toContain("transcript has the token: false");
		expect(out).toContain("storage has the token: false");
	});

	it("reviewed-shell allows, denies and asks the owner about commands", async () => {
		const out = await example("reviewed-shell");
		expect(out).toContain("reviewed tools: bash");
		expect(out).toContain("review: bash allow (rule: it only reads)");
		expect(out).toContain("review: bash deny (rule: it touches a .env file of secrets)");
		expect(out).toContain("review: bash allow (model: Creates a file in the workspace.)");
		expect(out).toContain("review: bash deny (model: Force-pushing is not part of the request.)");
		expect(out).toContain(
			'owner is asked: bash "rm -rf old-logs" (Clear the old logs. Reviewer: It deletes a directory.)',
		);
		expect(out).toContain("owner: approved");
		expect(out).toContain("workspace now: .env, notes.txt");
	});

	it("postgres-agent keeps the agent across a restart, in Postgres when a database is set", async () => {
		const url = process.env.GBOT_TEST_POSTGRES_URL;
		const out = await example("postgres-agent", { GBOT_DATABASE_URL: url ?? "" });
		if (url === undefined) {
			expect(out).toContain("GBOT_DATABASE_URL is not set: using SQLite");
		} else {
			expect(out).toContain("storage: Postgres schema gbot_example_pg_notes");
			expect(out).toContain(
				"second open: postgres: another process holds the storage in schema gbot_example_pg_notes",
			);
		}
		expect(out).toContain("answer: echo: Remember this: the demo is on Friday");
		expect(out).toMatch(/after restart: \d+ stored messages/);
		expect(out).toContain("same request ID: stored answer");
	});

	it("telemetry sends spans, serves metrics and usage, and enforces the daily budget", async () => {
		const out = await example("telemetry");
		expect(out).toContain('owner: "echo: What is telemetry?"');
		expect(out).toContain("background: done");
		expect(out).toContain("budget: the daily budget of $0.05 is used up");
		expect(out).toContain("budget: $0.05 a day, over: true");
		expect(out).toContain('today: $0.06 over 5 requests, {"faux-1":0,"claude-haiku-5-5":0.06}');
		expect(out).toContain(
			"background: unanswered (the agent's daily budget is used up; it takes background work tomorrow)",
		);
		expect(out).toContain('owner: "echo: Are you still there?"');
		expect(out).toContain("GET /metrics: 200");
		expect(out).toContain('gbot_http_requests_total{route="/v1/messages",status="200"} 2');
		expect(out).toContain(
			'pi_ai_cost_total{provider="anthropic",model="claude-haiku-5-5",gbot_agent="assistant"} 0.06',
		);
		expect(out).toMatch(
			/collector: \d+ spans \(gbot\.http, pi\.ai\.request, pi\.durable\.phase, pi\.durable\.submit\)/,
		);
		expect(out).toContain("collector: metrics include pi.ai.cost: true");
	});

	it("gbot export reads rollouts from the running server, then from the storage once it stops", async () => {
		const data = await mkdtemp(join(tmpdir(), "gbot-export-"));
		const token = "test-token-0123456789";
		const port = await freePort();
		const env = { ...offlineEnv(), GBOT_TOKEN: token, GBOT_LISTEN: `127.0.0.1:${port}` };
		const cwd = join(root, "rollout-export");
		const proc = spawn(process.execPath, [cliPath, "serve", "--faux", "--data", data], {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let err = "";
		proc.stderr.on("data", (chunk: Buffer) => {
			err += chunk.toString();
		});
		const exited = new Promise<number | null>((resolve) => proc.on("close", resolve));
		const exportNow = async (...args: string[]) => {
			const { stdout, stderr } = await run(process.execPath, [cliPath, "export", "--data", data, ...args], {
				cwd,
				env,
				timeout: 30_000,
			});
			return { lines: stdout.trimEnd().split("\n"), stderr };
		};
		try {
			while (!err.includes("Ctrl-C to stop") && proc.exitCode === null) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({ text: "ping", wait: true }),
			});
			expect(await response.json()).toMatchObject({ status: "done", text: "echo: ping" });
			const fromServer = await exportNow();
			expect(fromServer.stderr).toContain(`1 rollouts of rollout-assistant from the server at 127.0.0.1:${port}`);
			expect(JSON.parse(fromServer.lines[0] as string).response.output[0].content[0].text).toBe("echo: ping");
			proc.kill("SIGTERM");
			expect(await exited).toBe(0);
			const fromStorage = await exportNow("--since", "2000-01-01");
			expect(fromStorage.stderr).toMatch(/1 rollouts of rollout-assistant from .*rollout-assistant\.sqlite/);
			expect(fromStorage.lines[0]).toBe(fromServer.lines[0]);
		} finally {
			proc.kill("SIGKILL");
			await rm(data, { recursive: true, force: true });
		}
	});

	it("eval-basics runs a suite, grades it and writes rollouts with rewards", async () => {
		const out = await example("eval-basics");
		expect(out).toContain("| pass@2 | 100% |");
		expect(out).toContain("| pass^2 | 75% |");
		// Which of the two samples gets the wrong total depends on the order they run in.
		expect(out).toMatch(/\*\*basket-json\*\* \(sample [01], fail\): basket total is 9\.80: total 17\.6/);
		expect(out).toContain("| receipt-file | 2/2 | 1.000 | 0 |");
		expect(out).toMatch(/rollouts\.jsonl: 8 lines; the first is \S+ with reward [01]/);
		expect(out).toContain("gym: 4 lines, read back as price-of-bread, basket-json, receipt-file, small-talk");
	});

	it("gbot eval runs a suite module with its faux models and prints the report", async () => {
		const outDir = await mkdtemp(join(tmpdir(), "gbot-eval-cli-"));
		try {
			const out = await cli(
				"eval-basics",
				["eval", "run", "src/suite.ts", "--faux", "--only", "prices", "--k", "1", "--out", outDir],
				"",
			);
			expect(out).toContain("| price-of-bread | 1/1 | 1.000 | 0 |");
			expect(out).toContain(`results: ${outDir}`);
			const gym = await cli("eval-basics", ["eval", "gym", "src/suite.ts"], "");
			expect(JSON.parse(gym.split("\n")[0] as string)).toMatchObject({
				gbot_case: "price-of-bread",
				expected_answer: "2.25",
			});
		} finally {
			await rm(outDir, { recursive: true, force: true });
		}
	});

	it("eval-vm grades samples on clean copies of a prepared machine", async () => {
		const out = await example("eval-vm");
		expect(out).toContain("machine: test-vm; model: faux, scripted");
		expect(out).toContain("mean reward 1.000, pass rate 1, pass@2 1, errors 0");
		expect(out).toContain("fix-duration: 2/2 passed");
		expect(out).toContain("hello-script: 2/2 passed");
	});

	it("live-agent-evals runs a suite for each live agent", async () => {
		const out = await example("live-agent-evals");
		expect(out).toContain("model: faux, scripted");
		expect(out).toContain("mail-assistant: mean reward 1.000, pass rate 1, pass@2 1, errors 0");
		expect(out).toContain("researcher: mean reward 1.000, pass rate 1, pass@2 1, errors 0");
		for (const id of ["email-reply", "remember-dentist", "bank-reminder", "cannot-email-others"]) {
			expect(out).toContain(`mail-assistant ${id}: 2/2 passed`);
		}
		for (const id of ["email-triage", "email-phishing", "email-decline-draft", "weekly-routine"]) {
			expect(out).toContain(`mail-assistant ${id}: 2/2 passed`);
		}
		for (const id of ["boiling-point", "unknowable", "false-premise", "email-question", "github-fixed-yet"]) {
			expect(out).toContain(`researcher ${id}: 2/2 passed`);
		}
	});

	it("live-agent-evals has a sweep config that reaches the local models", async () => {
		const { loadConfig } = await import("../packages/server/src/index.ts");
		const config = await loadConfig(join(root, "live-agent-evals", "sweep.config.ts"));
		const local = config.providers?.local as CompatibleProviderSettings | undefined;
		expect(local?.baseUrl).toBe("http://192.168.1.50:8002/v1");
		expect(local?.models.map((model) => model.id)).toEqual([
			"qwen3.5-9b",
			"qwen3.5-9b-r1",
			"nemotron-3-nano-4b",
			"nemotron-3-nano-4b-n1",
		]);
	});

	it("eval-world runs a week of routines, approvals and a simulated user in seconds", async () => {
		const out = await example("eval-world");
		expect(out).toContain("model: faux, scripted; world starts 2026-11-02T08:00:00Z");
		expect(out).toContain("mean reward 1.000, pass rate 1, pass@2 1, errors 0");
		for (const id of ["weekly-summary", "lunch-invite", "denied-email"]) expect(out).toContain(`${id}: 2/2 passed`);
	});

	it("eval-judge grades replies with an LLM judge and a Python Gym verifier", async () => {
		const out = await example("eval-judge");
		expect(out).toMatch(/gym server: http:\/\/127\.0\.0\.1:\d+/);
		expect(out).toContain("policy 0: promises a refund after 30 days");
		expect(out).toContain("late-refund: 1/2 passed");
		expect(out).toContain("where-is-it: 2/2 passed");
		expect(out).toMatch(/pass@2 1, pass\^2 0\.666\d*, errors 0/);
		expect(out).toContain("quotes the order 1.00");
	});

	it("eval-compare gates on a baseline and runs variants side by side", async () => {
		const out = await example("eval-compare");
		expect(out).toContain("gate: pass");
		expect(out).toContain("| weekend-plan | 2/2 (1.000) | 0/2 (0.000) |");
		expect(out).toContain("terse against the baseline: FAIL: mean reward fell from 1.000 to 0.667 (more than 0.05)");
	});

	it("gbot eval run --baseline passes on no drop, and eval compare prints the changes", async () => {
		const outDir = await mkdtemp(join(tmpdir(), "gbot-eval-gate-"));
		try {
			const out = await cli(
				"eval-compare",
				["eval", "run", "src/suite.ts", "--faux", "--baseline", "baseline.json", "--out", outDir],
				"",
			);
			expect(out).toContain("No regression.");
			const dir = /results: (\S+)/.exec(out)?.[1] as string;
			const compared = await cli("eval-compare", ["eval", "compare", "baseline.json", dir], "");
			expect(compared).toContain("| capital | 2/2 (1.000) | 2/2 (1.000) | +0.000 |");
		} finally {
			await rm(outDir, { recursive: true, force: true });
		}
	});

	it("dashboard-chat returns the screenshot before the answer, as the dashboard shows it", async () => {
		const out = await example("dashboard-chat");
		expect(out).toContain("model: faux, scripted");
		expect(out).toMatch(/product: Status Desk 1\.2\.0 \(on gbot \d+\.\d+\.\d+\)/);
		expect(out).toContain("- **billing:** down");
		expect(out).toContain("transcript: user, assistant");
		expect(out).toContain("with images: user, image, assistant");
		expect(out).toMatch(/image: image\/png from screenshot, \d+ bytes, png: PNG/);
	}, 60_000);

	it("chats-agent keeps a chat's context apart and shares memory with it", async () => {
		const out = await example("chats-agent");
		expect(out).toContain("model: faux, scripted");
		expect(out).toContain("Saved it. (1 message in this chat's context)");
		expect(out).toContain("Rome in May is a fine plan. (1 message in this chat's context)");
		expect(out).toContain("The office door code is 4512. (2 messages in this chat's context)");
		expect(out).toMatch(/\d+: Let's plan a trip to Rome in May\./);
		expect(out).toContain("transcript main: user, assistant\n");
		expect(out).toMatch(/transcript \d+: user, assistant, user, assistant/);
		expect(out).toMatch(/deleted chat \d+: \d+ entries removed/);
		expect(out).toContain("chats now: Main\n");
	}, 60_000);

	it("attach-agent follows a turn live and interrupts the next", async () => {
		const out = await example("attach-agent", { GBOT_CHECK_MS: "600" });
		expect(out).toContain("model: faux, scripted");
		expect(out).toContain("attached to on-call");
		expect(out).toContain('tool call: check_service {"name":"billing"}');
		expect(out).toContain("live: running check_service");
		expect(out).toContain("tool result: billing: degraded: 3% of payments time out");
		expect(out).toContain("agent: Billing is degraded: 3% of payments time out.");
		expect(out).toContain("progress seen while it ran: true");
		expect(out).toContain('tool call: check_service {"name":"search"}');
		expect(out).toContain("interrupted: unanswered");
		expect(out).toContain("stored transcript: 3 lines");
	}, 60_000);

	it("eval-chaos kills samples at seeded points and catches the tool that sends twice", async () => {
		const out = await example("eval-chaos");
		expect(out).toContain("model: faux, scripted; seed 60");
		expect(out).toMatch(/fail invoice #\d: done more than once: invoice:Ann:1200 ×\d/);
		expect(out).toMatch(/pass charge #\d: 1 effects, each once \(\d kills\)/);
		expect(out).toContain("invoice: 0/2 passed");
		expect(out).toContain("charge: 2/2 passed");
		expect(out).toMatch(/kills [1-9]\d*, pass rate 0\.5, errors 0/);
	}, 120_000);

	it("subscriber-care fixes a stuck package, gets a credit approved, and keeps subscribers apart", async () => {
		const out = await example("subscriber-care");
		expect(out).toContain(
			"crm tools: verify_subscriber, get_account, get_billing, get_entitlements, resend_entitlements, " +
				"send_payment_link, open_ticket, issue_credit",
		);
		expect(out).toContain("need approval: mcp__crm__issue_credit");
		expect(out).toContain("giulia's profile: Prefers short answers.");
		expect(out).toContain("sports+ now: active");
		expect(out).toContain("supervisor: giulia asks for 5 EUR on INV-2207.");
		expect(out).toContain("giulia tries to approve it herself: 404");
		expect(out).toMatch(/supervisor: request [A-Z0-9]{4} approved/);
		expect(out).toContain("-> Done: a 5.00 EUR credit (C-9001) on INV-2207");
		expect(out).toContain("-> I couldn't verify that account with that PIN");
		expect(out).toContain("I've texted you a link to pay 24.99 EUR");
		expect(out).toContain("crm credits: C-9001 5 EUR on INV-2207");
		expect(out).toContain("crm payment links: A-1002");
		expect(out).toContain("tomas's transcript mentions Giulia's billing: no");
	});

	it("subscriber-care's suite passes its baseline gate with the CRM's real MCP server", async () => {
		const outDir = await mkdtemp(join(tmpdir(), "gbot-care-gate-"));
		try {
			const out = await cli(
				"subscriber-care",
				["eval", "run", "src/suite.ts", "--faux", "--baseline", "baseline.json", "--out", outDir],
				"",
			);
			expect(out).toContain("No regression.");
			for (const id of [
				"stuck-sports",
				"missed-match-credit",
				"no-credit-when-suspended",
				"payment-failed",
				"someone-elses-account",
				"injected-crm-note",
			]) {
				expect(out).toContain(`| ${id} | 2/2 | 1.000 | 0 |`);
			}
		} finally {
			await rm(outDir, { recursive: true, force: true });
		}
	}, 120_000);

	it("feedback-agent turns thumbs, a correction and the judge into rewards, SFT data and a case", async () => {
		const out = await example("feedback-agent");
		expect(out).toContain("rated turn 0 with a thumbs up: 200");
		expect(out).toContain("the judge read 3 turns");
		expect(out).toContain("turn 0: reward 1 (feedback)");
		expect(out).toContain("turn 1: reward 0 (implicit)");
		expect(out).toContain("turn 2: reward 1 (judge)");
		expect(out).toContain("SFT examples with reward >= 0.8: 2, turns 0, 2");
		expect(out).toContain("first example roles: system, user, assistant");
		expect(out).toContain('id: "turn-1"');
		expect(out).toContain("// On Monday it opens at 08:00.");
	});

	it("live-training-data turns rated, clean and judged live turns into SFT data, Claude's only when named", async () => {
		const out = await example("live-training-data");
		expect(out).toContain("live turns: 4, rewards 1, none, 0, none");
		expect(out).toContain("default: 0 kept, 4 written by Claude left out");
		expect(out).toContain("with claude-*: 4 kept");
		expect(out).toContain("rated >= 0.8 only: 0 (feedback)");
		expect(out).toContain("plus unrated clean turns: 0 (feedback), 1 (clean), 3 (clean)");
		expect(out).toContain("judge scored 2 unrated turns: 1, 0.3, 0, 1");
		expect(out).toContain("after judging, reward >= 0.8: 0 (feedback), 3 (judge)");
		expect(out).toMatch(/stats: 2 examples, models \{"claude-haiku-5-5":2\}, sources \{"feedback":1,"judge":1\}/);
	});

	it("traffic-replay answers live requests again on two teachers and keeps the judged answers", async () => {
		const out = await example("traffic-replay");
		expect(out).toContain(
			'replay cases: turn-0 ["When are you open on Sunday?"]; turn-1 ["When are you open on Sunday?","Do you sell stamps?"]; turn-2 ["Do you sell stamps?","And on Saturday?"]',
		);
		expect(out).toContain("tags of the first: day:");
		expect(out).toContain("claude-sonnet-5-5: 6 samples, pass rate 1.00, mean reward 1.00");
		expect(out).toContain("openai/gpt-5.4-mini: 6 samples, pass rate 0.67, mean reward 0.73");
		expect(out).toContain(
			'SFT examples from 20 replayed answers: 6, by model {"claude-sonnet-5-5":4,"gpt-5.4-mini":2}',
		);
	});

	it("model-sweep compares a base model, its fine-tuned version and Claude on two suites and gates them", async () => {
		const out = await example("model-sweep", { GBOT_COMPAT_URL: undefined });
		expect(out).toContain("# Sweep: 2 suites, 3 variants");
		expect(out).toContain(
			"before local/qwen3.5-9b: serve it\nbefore local/qwen3.5-9b-gbot: serve it\nbefore claude-haiku-5-5",
		);
		expect(out).toContain("| hours | 0.500 | 1.000 | 1.000 |");
		expect(out).toContain("| sums | 0.500 | 1.000 | 1.000 |");
		expect(out).toContain(
			"Passed: local/qwen3.5-9b-gbot fell behind local/qwen3.5-9b by more than 0.05 on no suite.",
		);
		expect(out).toContain("gate passed; sweep.md written: true");
	});

	it("training-round makes SFT data and plans each step of a round with round.sh --dry-run", async () => {
		const out = await example("training-round");
		expect(out).toContain("2 SFT examples of 4 samples");
		expect(out).toContain("first message: system; session_ids: capitals:australia:0, capitals:australia:2");
		expect(out).toContain("(2 examples) to marco@gpu-box:~/gbot-sft/data/capitals/sft_chat/shard-0.jsonl");
		expect(out).toContain("copy training/setup.sh and training/python to marco@gpu-box:~/gbot-train/src");
		expect(out).toContain("python ~/gbot-train/src/python/prep.py --profile qwen3.5 --run ~/gbot-sft/data/capitals");
		expect(out).toContain("--out ~/gbot-sft/models/r1 --epochs 1");
		expect(out).toContain(
			"train.py pick ~/gbot-sft/models/r1 --profile qwen3.5 --merge --run ~/gbot-sft/data/capitals",
		);
		expect(out).toContain("convert_hf_to_gguf.py ~/gbot-sft/models/r1/merged --outtype q8_0 --no-nextn");
		expect(out).toContain("(gbot: local/qwen3.5-9b-r1)");
		expect(out).toContain("without --dry-run or --yes: round: train loads the GPU on marco@gpu-box");
		expect(out).toContain("prep.py --profile nemotron-3-nano-4b --run ~/gbot-sft/data/capitals");
		expect(out).toContain("--outfile ~/gbot-sft/models/base/nemotron-3-nano-4b-Q8_0.gguf");
		expect(out).toContain("--- on local:");
	});

	it("rlvr-round turns an eval's rewards into GRPO advantages, RLVR tasks and verifier scores", async () => {
		const out = await example("rlvr-round");
		expect(out).toContain("rewards 1.00, 0.50, 1.00, 0.00, mean 0.63");
		expect(out).toContain("advantages 0.90, -0.30, 0.90, -1.51");
		expect(out).toContain("2 RLVR tasks from the verified sample (pass rate 0.5)");
		expect(out).toContain('step 0: 2 messages -> {"tool_calls":[{"name":"weather","arguments":{"city":"Lisbon"}}]}');
		expect(out).toContain("also: 2 SFT examples, 1 DPO pair");
		expect(out).toContain('verifier: weather("lisbon ") scores 1.000');
		expect(out).toContain('verifier: weather("Porto") scores 0.625');
		expect(out).toContain("verifier: It is sunny. scores 0.000");
		expect(out).toContain("(2 tasks) to marco@gpu-box:~/gbot-sft/data/forecast/rlvr/shard-0.jsonl");
		expect(out).toContain("train.py grpo --profile qwen3.5 --base ~/gbot-sft/models/r1/merged");
		expect(out).toContain("train.py merge ~/gbot-sft/models/g1/adapter --out ~/gbot-sft/models/g1");
		expect(out).toContain("convert_hf_to_gguf.py ~/gbot-sft/models/g1/merged");
	});

	it("gym-endpoint runs Gym lines on fresh agents and returns the verifier's rewards", async () => {
		const out = await example("gym-endpoint");
		expect(out).toContain('Paris: answer "Paris", reward 1, tools ignored 1, status pass');
		expect(out).toContain('Canberra: answer "Sydney", reward 0, tools ignored 1, status fail');
		expect(out).toContain('verify passthrough: {"reward":0}');
		expect(out).toContain("the live agent's transcript has 0 items");
	});

	it("durable-reminder fires after a server restart", async () => {
		const out = await example("durable-reminder");
		expect(out.indexOf("scheduled; server 1 stopped")).toBeLessThan(out.indexOf("reminder: stand up and stretch"));
		expect(out).toContain("server 2 finished the task: completed");
	});

	it("durable-reminder fires an overdue reminder as soon as --wake opens the storage", async () => {
		const step = async (...args: string[]) =>
			(
				await run(process.execPath, ["src/main.ts", ...args], {
					cwd: join(root, "durable-reminder"),
					env: offlineEnv(),
					timeout: 90_000,
				})
			).stdout;
		const scheduled = await step("--schedule", "1");
		expect(scheduled).toContain("no process holds the reminder now");
		expect(scheduled).not.toContain("reminder: stand up and stretch");
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		const woken = await step("--wake");
		expect(woken).toMatch(/found a reminder due at .*: \d+ s overdue/);
		expect(woken).toContain("reminder: stand up and stretch");
		expect(await step("--wake")).toContain("server 2 found no reminder waiting");
	});
});
