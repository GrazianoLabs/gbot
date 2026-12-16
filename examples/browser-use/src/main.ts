// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Let an agent browse the web with Claude's browser use tools: it reads pages as accessibility trees with element
// references, clicks and fills forms by reference, and manages tabs, through gbot's browserUse() extension.
//
// With GBOT_FC=1 and ANTHROPIC_API_KEY on a host where `infra/firecracker/setup.sh desktop` has run, Claude Opus 5.5
// browses with the Chrome on the desktop image of a Firecracker microVM, through desktopBrowser(). With GBOT_CDP set to
// a Chrome's DevTools address instead (start one with `google-chrome --headless=new --remote-debugging-port=9222` and
// set GBOT_CDP=http://127.0.0.1:9222), Claude works that Chrome through cdpBrowser(). Otherwise a scripted faux model
// searches a small site on fakeBrowser(), which serves pages from memory, so the example runs anywhere.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import {
	type Browser,
	type BrowserUseOptions,
	browserUse,
	cdpBrowser,
	desktopBrowser,
	fakeBrowser,
	firecrackerComputer,
	firecrackerHostProblem,
} from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";

const key = Boolean(process.env.ANTHROPIC_API_KEY);
const vm = process.env.GBOT_FC === "1" && key;
const endpoint = process.env.GBOT_CDP;
const live = vm || Boolean(endpoint && key);
const models = createModels();

/** Prints each action as it runs. */
function logged(browser: Browser): Browser {
	return {
		run: async (call, context) => {
			const input = Object.entries(call.input)
				.map(([name, value]) => `${name}=${JSON.stringify(value)}`)
				.join(" ");
			console.log(`action: ${call.member}${input ? ` ${input}` : ""}`);
			return await browser.run(call, context);
		},
	};
}

let browser: BrowserUseOptions["browser"];
let env: Parameters<typeof AgentHost.open>[0]["env"];
let close = async () => {};
let question = "Go to example.com, follow its link, and tell me the title of the page it leads to.";
if (vm) {
	const problem = await firecrackerHostProblem({ image: "desktop" });
	if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
	const data = await mkdtemp(join(tmpdir(), "gbot-browser-use-"));
	const computer = firecrackerComputer({
		stateDir: join(data, "vm"),
		image: "desktop",
		memMib: 2048,
		onLog: (text) => process.stdout.write(`[computer] ${text}`),
	});
	env = computer;
	const desktop = desktopBrowser();
	browser = async (api, context) => logged(await desktop(api, context));
	close = async () => {
		await computer.close();
		await rm(data, { recursive: true, force: true });
	};
	models.setProvider(anthropicProvider());
	console.log("browser: Chrome on the desktop image of a Firecracker microVM; model: Claude Opus 5.5");
} else if (live) {
	const chrome = cdpBrowser({ endpoint: endpoint as string });
	const shown = logged(chrome);
	browser = () => shown;
	close = async () => chrome.close();
	models.setProvider(anthropicProvider());
	console.log(`browser: Chrome at ${endpoint}; model: Claude Opus 5.5`);
} else {
	const fake = logged(
		fakeBrowser({
			pages: {
				"https://docs.example.com/": {
					title: "Example Docs",
					text: "Guides and reference for the example project.",
					links: { Guides: "/guides", Reference: "/reference" },
					fields: ["Search"],
					buttons: { Search: "/search?q={Search}" },
				},
				"https://docs.example.com/search?q=durable%20tasks": {
					title: "Search: durable tasks",
					text: "1 result. Durable tasks: a task sleeps, survives a restart of the server, and wakes on time.",
				},
			},
		}),
	);
	browser = () => fake;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		// One batch: open the site, find the search field, fill it, press the button, and read the result.
		fauxAssistantMessage(
			[
				fauxToolCall("browser_navigate", { url: "docs.example.com" }),
				fauxToolCall("browser_find", { query: "search field" }),
				fauxToolCall("browser_form_input", { target: { type: "ref", ref: "ref_3" }, value: "durable tasks" }),
				fauxToolCall("browser_left_click", { target: { type: "ref", ref: "ref_4" } }),
				fauxToolCall("browser_get_page_text", {}),
			],
			{ stopReason: "toolUse" },
		),
		(context) => {
			const last = context.messages.at(-1);
			const page = last?.role === "toolResult" ? last.content.find((block) => block.type === "text") : undefined;
			const sentence = page?.type === "text" ? page.text.split("\n").at(-1) : "nothing";
			return fauxAssistantMessage(`The docs say: ${sentence}`);
		},
	]);
	models.setProvider(faux.provider);
	question = "Search docs.example.com for durable tasks and tell me what it says.";
	console.log("browser: fakeBrowser (set ANTHROPIC_API_KEY and GBOT_FC=1 or GBOT_CDP for a real Chrome)");
}

const agent = defineAgent({
	name: "browser",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions: "You have a web browser. Use the browser tools to read pages and work them. Be brief.",
	extensions: [browserUse({ browser })],
});

const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models, env });
try {
	const result = await host.ask(question);
	console.log(result.status === "done" ? `answer: ${result.text}` : `Unanswered: ${result.reason}`);
	for (const [model, usage] of Object.entries((await host.harness.usage(BACKGROUND_CONTEXT)).models)) {
		console.log(
			`usage: ${model}: ${usage.input} input, ${usage.output} output, ${usage.cacheRead} cache-read, ${usage.cacheWrite} cache-write tokens, $${usage.cost.total.toFixed(4)}`,
		);
	}
} finally {
	await host.close();
	await close();
}
