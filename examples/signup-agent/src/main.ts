// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A real computer use agent: Claude works a desktop the way a person does, by looking at screenshots and using the
// mouse and keyboard, with no shell and no browser API. The task: open Chrome from the panel and fill in a sign-up
// form on a small web site that this program serves inside the VM. Afterwards the program checks the site's own
// request log, in the VM, for the submitted form: the right name, email, plan and consent.
//
// Live: GBOT_FC=1 and ANTHROPIC_API_KEY on a host where `infra/firecracker/setup.sh desktop` has run; GBOT_FC_JAILER=1
// adds the jailer. The program prints a view link (GBOT_VIEW_LISTEN, default 127.0.0.1:6080) to watch the agent work;
// GBOT_VIEW_HOLD=1 keeps it up at the end. Otherwise a scripted faux model clicks and types on fakeDesktop(), so the
// example runs offline and in CI; the check then only counts the actions, since there is no site to submit to.
//
// GBOT_DATA=<dir> keeps the run in that directory: the agent's SQLite storage, and the VM's disk and the snapshot it
// is saved to at the end. Another run on the same directory continues the conversation on the same machine. Without
// it, the run is in a temporary directory that is deleted at the end.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	computerUse,
	fakeDesktop,
	fakeVncServer,
	firecrackerComputer,
	firecrackerHostProblem,
	type MicrovmComputer,
	microvmComputer,
	testVm,
} from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { AgentHost, type HostPort, startViewServer } from "@gbot/server";

const live = process.env.GBOT_FC === "1" && Boolean(process.env.ANTHROPIC_API_KEY);
// Claude Haiku 5.5 by default, which passes this example live; GBOT_MODEL picks another, such as claude-sonnet-5-5
// or claude-opus-5-5.
const MODEL = process.env.GBOT_MODEL ?? "claude-haiku-5-5";
const kept = process.env.GBOT_DATA || undefined;
const data = kept === undefined ? await mkdtemp(join(tmpdir(), "gbot-signup-agent-")) : resolve(kept);
if (kept !== undefined) await mkdir(data, { recursive: true });
const log = (text: string) => process.stdout.write(`[computer] ${text}`);
const cleanup: (() => Promise<void>)[] = [
	async () =>
		kept === undefined ? rm(data, { recursive: true, force: true }) : console.log(`kept: ${data} (GBOT_DATA)`),
];

// The site: a form whose submission is a GET request, so the web server's log records every field.
const SITE = "/srv/gbot-site";
const FORM = `<!doctype html>
<html><head><meta charset="utf-8"><title>Durable Weekly: sign up</title>
<style>body{font:18px sans-serif;margin:40px auto;max-width:560px}label{display:block;margin:14px 0 4px}
input[type=text],input[type=email]{width:100%;font-size:18px;padding:6px}button{font-size:18px;margin-top:20px;padding:8px 20px}</style>
</head><body>
<h1>Durable Weekly</h1><p>News about agents that survive restarts.</p>
<form action="/thanks.html" method="get">
<label for="name">Full name</label><input type="text" id="name" name="name" required>
<label for="email">Email</label><input type="email" id="email" name="email" required>
<p>How often?</p>
<label><input type="radio" name="plan" value="weekly"> Every week</label>
<label><input type="radio" name="plan" value="monthly"> Once a month</label>
<label><input type="checkbox" name="agree" required> I agree to receive email</label>
<button type="submit">Sign up</button>
</form></body></html>
`;
const THANKS = `<!doctype html><html><head><meta charset="utf-8"><title>Thanks</title></head>
<body style="font:18px sans-serif;margin:40px"><h1>Thanks for signing up!</h1></body></html>
`;

/** Run a command in the VM and return its exit code and output. */
async function sh(env: ExecutionEnv, command: string): Promise<{ code: number; output: string }> {
	let output = "";
	const result = await env.exec(command, { onOutput: (text) => (output += text) }, BACKGROUND_CONTEXT);
	if (!result.ok) throw result.error;
	return { code: result.value.exitCode, output: output.trim() };
}

/** The address of a started VM, on whichever tap device it took. */
function guestAddress(computer: MicrovmComputer): string {
	if (computer.vm.address === undefined) throw new Error(`${computer.vm.name} has no address`);
	return computer.vm.address;
}

try {
	let computer: MicrovmComputer;
	let screen: Parameters<typeof computerUse>[0];
	let vnc: HostPort;
	let actions = () => 0;
	const models = createModels();
	if (live) {
		const jailer = process.env.GBOT_FC_JAILER === "1";
		const problem = await firecrackerHostProblem({ image: "desktop", jailer });
		if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
		computer = firecrackerComputer({
			stateDir: join(data, "vm"),
			image: "desktop",
			memMib: 2048,
			jailer,
			onLog: log,
		});
		screen = {}; // the VM's screen, through xdotool
		await computer.start(); // so its address is known: another running VM may hold the first tap device
		vnc = { host: guestAddress(computer), port: 5900 }; // x11vnc in the desktop image
		models.setProvider(anthropicProvider());
		console.log(`machine: Firecracker microVM, desktop image${jailer ? ", jailed" : ""}; model: ${MODEL}`);
	} else {
		computer = microvmComputer(testVm({ root: join(data, "machine") }));
		const desktop = fakeDesktop();
		const server = await fakeVncServer(desktop);
		cleanup.push(() => server.close());
		screen = { desktop: () => desktop };
		vnc = server;
		actions = () => desktop.actions.length;
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("screenshot", {}),
					fauxToolCall("left_click", { coordinate: [19, 781] }), // Chrome's launcher
					fauxToolCall("wait", { duration: 0.1 }),
					fauxToolCall("left_click", { coordinate: [540, 62] }), // the address bar
					fauxToolCall("type", { text: "127.0.0.1:8000\n" }),
					fauxToolCall("screenshot", {}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("left_click", { coordinate: [640, 260] }),
					fauxToolCall("type", { text: "Ada Lovelace" }),
					fauxToolCall("left_click", { coordinate: [640, 330] }),
					fauxToolCall("type", { text: "ada@example.com" }),
					fauxToolCall("left_click", { coordinate: [380, 420] }),
					fauxToolCall("left_click", { coordinate: [380, 500] }),
					fauxToolCall("left_click", { coordinate: [420, 560] }),
					fauxToolCall("screenshot", {}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("I filled in the form for Ada Lovelace, weekly, and submitted it."),
		]);
		models.setProvider(faux.provider);
		console.log(
			"machine: testVm and fakeDesktop; model: faux, scripted (set GBOT_FC=1 and ANTHROPIC_API_KEY for the real agent)",
		);
	}
	// close() saves the machine for the next run; stop() discards it, since the directory is deleted.
	cleanup.push(() => (kept === undefined ? computer.stop() : computer.close()));

	const agent = defineAgent({
		name: "signup",
		model: live ? { provider: "anthropic", modelId: MODEL } : { provider: "faux", modelId: "faux-1" },
		instructions:
			"You have a Linux desktop with a 1280x800 screen. Use the computer tools to see it and work it with the mouse " +
			"and keyboard. Chrome's launcher is the first icon in the panel at the bottom left. Finish each batch of actions " +
			"with a screenshot, and check the screen before you say you are done.",
		extensions: [computerUse(screen)],
	});
	const storage = await openNodeSqliteStorage(join(data, "signup.sqlite"));
	const host = await AgentHost.open({ agent, storage, models, env: computer });
	cleanup.push(() => host.close());

	// Serve the site inside the VM, on the guest's loopback, where only its own Chrome reaches it.
	const env = await computer({ conversationId: host.root.id } as never);
	if (live) {
		await sh(env, `mkdir -p ${SITE}`);
		for (const [name, content] of Object.entries({ "index.html": FORM, "thanks.html": THANKS })) {
			const written = await env.writeFile(`${SITE}/${name}`, content, BACKGROUND_CONTEXT);
			if (!written.ok) throw written.error;
		}
		await sh(
			env,
			`cd ${SITE} && setsid nohup python3 -m http.server 8000 --bind 127.0.0.1 > ${SITE}.log 2>&1 < /dev/null &`,
		);
		console.log("site: http://127.0.0.1:8000 inside the VM");
	}

	const listen = (process.env.GBOT_VIEW_LISTEN ?? (live ? "127.0.0.1:6080" : "127.0.0.1:0")).split(":");
	const view = await startViewServer({ vnc, listen: { host: listen[0], port: Number(listen[1]) } });
	cleanup.push(() => view.close());
	console.log(`view: ${view.url} (view only)`);

	const started = Date.now();
	const result = await host.ask(
		"Open Chrome and go to http://127.0.0.1:8000. Sign up for the newsletter there as Ada Lovelace, " +
			"ada@example.com, every week, agreeing to receive email. Tell me what the page says after you submit.",
	);
	console.log(`agent: ${result.status === "done" ? result.text : `[unanswered: ${result.reason}]`}`);
	console.log(`took: ${((Date.now() - started) / 1000).toFixed(1)} s`);

	// Check the submission in the site's request log, independently of what the agent said.
	let ok: boolean;
	if (live) {
		const logged = await sh(env, `grep -o 'GET /thanks.html?[^ ]*' ${SITE}.log | tail -1`);
		const query = new URLSearchParams(logged.output.replace(/^GET \/thanks\.html\?/, ""));
		const got = Object.fromEntries(query);
		console.log(`check: the site got ${logged.output === "" ? "no submission" : JSON.stringify(got)}`);
		ok =
			got.name === "Ada Lovelace" && got.email === "ada@example.com" && got.plan === "weekly" && got.agree === "on";
	} else {
		console.log(`check: ${actions()} actions on the fake desktop (no site offline)`);
		ok = actions() > 0;
	}
	console.log(ok ? "result: signed up" : "result: NOT signed up");
	for (const [model, usage] of Object.entries((await host.harness.usage(BACKGROUND_CONTEXT)).models)) {
		console.log(
			`usage: ${model}: ${usage.input + usage.cacheRead + usage.cacheWrite} input, ${usage.output} output tokens, $${usage.cost.total.toFixed(4)}`,
		);
	}
	if (!ok) process.exitCode = 1;

	if (process.env.GBOT_VIEW_HOLD === "1") {
		console.log("holding the view open; Ctrl-C to stop");
		await new Promise((done) => process.once("SIGINT", done));
	}
} finally {
	for (const close of cleanup.reverse()) await close();
}
