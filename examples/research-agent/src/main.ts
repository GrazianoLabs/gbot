// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A real research agent: Claude browses the web with Chrome on its own desktop VM, through browser use, and writes
// what it found to a file on that machine with the coding tools. The task: find Firecracker's newest release on
// GitHub and write a short report. Afterwards this program checks the report itself: it exists, and the version in it
// is the one GitHub's API names as the latest release. (Offline, the fake page and its "changes" are made up.)
//
// Live: GBOT_FC=1 and ANTHROPIC_API_KEY on a host where `infra/firecracker/setup.sh desktop` has run; GBOT_FC_JAILER=1
// adds the jailer. `gbot view` in another terminal shows Chrome as the agent works. The browser may open only
// github.com and its subdomains. Otherwise a scripted faux model reads a fake GitHub page on fakeBrowser() and writes
// the report on testVm(), so the example runs offline and in CI.
//
// GBOT_DATA=<dir> keeps the run in that directory: the agent's SQLite storage, and the VM's disk and the snapshot it
// is saved to at the end. Another run on the same directory continues the conversation on the same machine. Without
// it, the run is in a temporary directory that is deleted at the end.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
	type BrowserUseOptions,
	browserUse,
	desktopBrowser,
	fakeBrowser,
	firecrackerComputer,
	firecrackerHostProblem,
	type MicrovmComputer,
	microvmComputer,
	testVm,
} from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";

const live = process.env.GBOT_FC === "1" && Boolean(process.env.ANTHROPIC_API_KEY);
// Claude Haiku 5.5 by default, which passes this example live; GBOT_MODEL picks another, such as claude-sonnet-5-5
// or claude-opus-5-5.
const MODEL = process.env.GBOT_MODEL ?? "claude-haiku-5-5";
const kept = process.env.GBOT_DATA || undefined;
const data = kept === undefined ? await mkdtemp(join(tmpdir(), "gbot-research-agent-")) : resolve(kept);
if (kept !== undefined) await mkdir(data, { recursive: true });
const log = (text: string) => process.stdout.write(`[computer] ${text}`);
const RELEASES = "https://github.com/firecracker-microvm/firecracker/releases";

let computer: MicrovmComputer;
let browser: BrowserUseOptions["browser"];
const models = createModels();
if (live) {
	const jailer = process.env.GBOT_FC_JAILER === "1";
	const problem = await firecrackerHostProblem({ image: "desktop", jailer });
	if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
	computer = firecrackerComputer({ stateDir: join(data, "vm"), image: "desktop", memMib: 2048, jailer, onLog: log });
	browser = desktopBrowser({ allowHosts: ["github.com"] });
	models.setProvider(anthropicProvider());
	console.log(`machine: Firecracker microVM, desktop image${jailer ? ", jailed" : ""}; model: ${MODEL}`);
} else {
	computer = microvmComputer(testVm({ root: join(data, "machine") }), { onLog: log });
	const pages = fakeBrowser({
		pages: {
			[`${RELEASES}`]: {
				title: "Releases · firecracker-microvm/firecracker",
				text: "Firecracker v1.17.0 Latest. Released Oct 21. Added: an example feature. Fixed: an example bug. Changed: an example default.",
			},
		},
	});
	browser = () => pages;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const pageText = (context: Context) => {
		const result = context.messages.findLast((message) => message.role === "toolResult");
		return result?.content.map((block) => (block.type === "text" ? block.text : "")).join("") ?? "";
	};
	faux.setResponses([
		fauxAssistantMessage(
			[fauxToolCall("browser_navigate", { url: RELEASES }), fauxToolCall("browser_get_page_text", {})],
			{
				stopReason: "toolUse",
			},
		),
		(context) => {
			const version = /v\d+\.\d+\.\d+/.exec(pageText(context))?.[0] ?? "unknown";
			const report = `# Firecracker ${version}\n\nReleased Oct 21.\n\n- Added an example feature\n- Fixed an example bug\n- Changed an example default\n`;
			return fauxAssistantMessage(fauxToolCall("write", { path: "report.md", content: report }), {
				stopReason: "toolUse",
			});
		},
		fauxAssistantMessage("The newest release is Firecracker v1.17.0; I wrote report.md with its three main changes."),
	]);
	models.setProvider(faux.provider);
	console.log(
		"machine: testVm and fakeBrowser; model: faux, scripted (set GBOT_FC=1 and ANTHROPIC_API_KEY for the real agent)",
	);
}

const agent = defineAgent({
	name: "researcher",
	model: live ? { provider: "anthropic", modelId: MODEL } : { provider: "faux", modelId: "faux-1" },
	instructions:
		"You are a research assistant with a Linux computer and a web browser. Read pages with the browser tools: prefer " +
		"get_page_text and find over screenshots. Write files with the file tools. Be brief in your answer.",
	extensions: [CodingTools, browserUse({ browser })],
});

const storage = await openNodeSqliteStorage(join(data, "researcher.sqlite"));
const host = await AgentHost.open({ agent, storage, models, env: computer });
try {
	const started = Date.now();
	const result = await host.ask(
		`Find the newest release of Firecracker on its GitHub releases page (${RELEASES}). Write report.md in your ` +
			"working directory: a heading with the version, its release date, and its three most notable changes as " +
			"bullets, one line each.",
	);
	console.log(`agent: ${result.status === "done" ? result.text : `[unanswered: ${result.reason}]`}`);
	console.log(`took: ${((Date.now() - started) / 1000).toFixed(1)} s`);

	// Check the report, independently of what the agent said.
	const env = await computer({ conversationId: host.root.id } as never);
	const read = await env.readTextFile("report.md", BACKGROUND_CONTEXT);
	const report = read.ok ? read.value : "";
	console.log(read.ok ? `report.md:\n${report.trim()}` : "check: no report.md");
	const expected = live ? await latestRelease() : "v1.17.0";
	const found = report.match(/v?\d+\.\d+\.\d+/)?.[0];
	const ok = found !== undefined && found.replace(/^v?/, "v") === expected;
	console.log(
		`check: report names ${found ?? "no version"}, ${live ? "GitHub's API says the latest is" : "expected"} ${expected}: ${ok ? "match" : "MISMATCH"}`,
	);
	for (const [model, usage] of Object.entries((await host.harness.usage(BACKGROUND_CONTEXT)).models)) {
		console.log(
			`usage: ${model}: ${usage.input + usage.cacheRead + usage.cacheWrite} input, ${usage.output} output tokens, $${usage.cost.total.toFixed(4)}`,
		);
	}
	if (!ok) process.exitCode = 1;
} finally {
	await host.close();
	if (kept === undefined) {
		await computer.stop(); // discards the machine, since the directory is deleted
		await rm(data, { recursive: true, force: true });
	} else {
		await computer.close(); // saves the machine for the next run
		console.log(`kept: ${data} (GBOT_DATA)`);
	}
}

/** The latest release's tag, from GitHub's API, as the check's ground truth. */
async function latestRelease(): Promise<string> {
	const response = await fetch("https://api.github.com/repos/firecracker-microvm/firecracker/releases/latest", {
		headers: { Accept: "application/vnd.github+json", "User-Agent": "gbot-research-agent-example" },
	});
	if (!response.ok) throw new Error(`GitHub's API answered ${response.status}`);
	return ((await response.json()) as { tag_name: string }).tag_name;
}
