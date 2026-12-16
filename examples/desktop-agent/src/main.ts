// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Everything an agent's computer offers through milestone 3, on one machine: a shell and files (pi-durable's coding
// tools), Claude's browser use and computer use on the same Chrome, a live view of the screen, and snapshot on idle.
// Between the two requests the machine is saved, as it is after 10 idle minutes, and the second request restores it:
// Chrome is still on the page the agent opened, and the notes it wrote are still on its disk.
//
// With GBOT_FC=1 on a host where `infra/firecracker/setup.sh desktop` has run, this is the desktop image of a
// Firecracker microVM (GBOT_FC_JAILER=1 runs it under the jailer), and the view shows the VM's own screen. Otherwise
// the shell runs on testVm(), the screen is fakeDesktop() shown by fakeVncServer(), and the browser is fakeBrowser(),
// so the example runs anywhere. Uses Claude when ANTHROPIC_API_KEY is set, otherwise a scripted faux model.
// GBOT_VIEW_HOLD=1 keeps the view up at the end until Ctrl-C, so you can open its link.
//
// GBOT_DATA=<dir> keeps the run in that directory: the agent's SQLite storage, and the VM's disk and the snapshot it
// is saved to at the end. Another run on the same directory continues the conversation on the same machine. Without
// it, the run is in a temporary directory that is deleted at the end.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
	type BrowserUseOptions,
	browserUse,
	computerUse,
	desktopBrowser,
	fakeBrowser,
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

const vm = process.env.GBOT_FC === "1";
const live = Boolean(process.env.ANTHROPIC_API_KEY);
const kept = process.env.GBOT_DATA || undefined;
const data = kept === undefined ? await mkdtemp(join(tmpdir(), "gbot-desktop-agent-")) : resolve(kept);
if (kept !== undefined) await mkdir(data, { recursive: true });
const log = (text: string) => process.stdout.write(`[computer] ${text}`);
const cleanup: (() => Promise<void>)[] = [
	async () =>
		kept === undefined ? rm(data, { recursive: true, force: true }) : console.log(`kept: ${data} (GBOT_DATA)`),
];

try {
	let computer: MicrovmComputer;
	let browser: BrowserUseOptions["browser"];
	let screen: Parameters<typeof computerUse>[0];
	let vnc: HostPort;
	if (vm) {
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
		browser = desktopBrowser(); // the desktop's Chrome, over DevTools; opens it when it isn't running
		screen = {}; // the VM's screen, through xdotool
		await computer.start(); // so the view has a screen to show from the start
		// x11vnc in the desktop image, at the VM's address: another running VM may hold the first tap device
		if (computer.vm.address === undefined) throw new Error(`${computer.vm.name} has no address`);
		vnc = { host: computer.vm.address, port: 5900 };
		console.log(`machine: Firecracker microVM, desktop image${jailer ? ", jailed" : ""}`);
	} else {
		computer = microvmComputer(testVm({ root: join(data, "machine") }), { onLog: log });
		const desktop = fakeDesktop();
		const server = await fakeVncServer(desktop);
		cleanup.push(() => server.close());
		const pages = fakeBrowser(); // one page, at https://example.com/
		browser = () => pages;
		screen = { desktop: () => desktop };
		vnc = server;
		console.log("machine: testVm, fakeDesktop and fakeBrowser (set GBOT_FC=1 on a prepared host for the VM)");
	}
	// close() saves the machine for the next run; stop() discards it, since the directory is deleted.
	cleanup.push(() => (kept === undefined ? computer.stop() : computer.close()));

	const listen = (process.env.GBOT_VIEW_LISTEN ?? (vm ? "127.0.0.1:6080" : "127.0.0.1:0")).split(":");
	const view = await startViewServer({ vnc, listen: { host: listen[0], port: Number(listen[1]) } });
	cleanup.push(() => view.close());
	console.log(`view: ${view.url} (view only)`);

	const models = createModels();
	if (live) {
		models.setProvider(anthropicProvider());
	} else {
		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		faux.setResponses([
			// First request: open the page and read it with browser use, then write a note with the coding tools.
			fauxAssistantMessage(
				[fauxToolCall("browser_navigate", { url: "example.com" }), fauxToolCall("browser_get_page_text", {})],
				{ stopReason: "toolUse" },
			),
			(context) => {
				const title = /Example Domain/.exec(lastOutput(context))?.[0] ?? "no title";
				return fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt", content: `${title}\n` }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("I read example.com and saved its title to notes.txt."),
			// Second request, after the machine was saved: the first tool call restores it.
			fauxAssistantMessage(
				[
					fauxToolCall("browser_list_tabs", {}),
					fauxToolCall("screenshot", {}), // computer use: the whole screen
					fauxToolCall("bash", { command: "cat notes.txt" }),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				const results = context.messages.filter((message) => message.role === "toolResult").slice(-3);
				const [tabs, shot, notes] = results.map((result) =>
					result.content.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join(""),
				);
				const tab = /example\.com/.test(tabs ?? "") ? "still on example.com" : "not on example.com";
				return fauxAssistantMessage(
					`Chrome is ${tab}; the screenshot came back as ${shot}; notes.txt says ${notes?.trim()}.`,
				);
			},
		]);
		models.setProvider(faux.provider);
	}

	const agent = defineAgent({
		name: "desktop",
		model: live
			? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
			: { provider: "faux", modelId: "faux-1" },
		instructions:
			"You have a Linux computer with a desktop and Chrome. Prefer the browser tools for web pages, the shell and " +
			"file tools for files, and the computer tools only for what neither can do. Be brief.",
		extensions: [CodingTools, browserUse({ browser }), computerUse(screen)],
	});
	const storage = await openNodeSqliteStorage(join(data, "desktop.sqlite"));
	const host = await AgentHost.open({ agent, storage, models, env: computer });
	cleanup.push(() => host.close());
	const say = (result: Awaited<ReturnType<typeof host.ask>>) =>
		result.status === "done" ? result.text : `[unanswered: ${result.reason}]`;

	console.log(`agent: ${say(await host.ask("Open example.com, and save the page's title to notes.txt."))}`);
	// What the idle timer does after 10 minutes without tool calls, done now.
	await computer.suspend();
	console.log(`suspended: ${computer.suspended}`);
	console.log(
		`agent: ${say(await host.ask("Is Chrome still on that page? Take a screenshot, and read notes.txt back."))}`,
	);

	if (process.env.GBOT_VIEW_HOLD === "1") {
		console.log("holding the view open; Ctrl-C to stop");
		await new Promise((done) => process.once("SIGINT", done));
	}
} finally {
	for (const close of cleanup.reverse()) await close();
}

/** The text of the last tool result. */
function lastOutput(context: Context): string {
	const result = context.messages.findLast((message) => message.role === "toolResult");
	return result?.content.map((block) => (block.type === "text" ? block.text : "")).join("") ?? "";
}
