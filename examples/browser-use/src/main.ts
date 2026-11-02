// Let an agent browse the web with Claude's browser use tools: it reads pages as accessibility trees with element
// references, clicks and fills forms by reference, and manages tabs, through gbot's browserUse() extension.
//
// With ANTHROPIC_API_KEY and GBOT_CDP set to a Chrome's DevTools address (start one with
// `google-chrome --headless=new --remote-debugging-port=9222` and set GBOT_CDP=http://127.0.0.1:9222), Claude Opus 5.5
// works that Chrome through cdpBrowser(). Otherwise a scripted faux model searches a small site on fakeBrowser(), which
// serves pages from memory, so the example runs anywhere.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { type Browser, browserUse, cdpBrowser, fakeBrowser } from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";

const endpoint = process.env.GBOT_CDP;
const live = Boolean(endpoint && process.env.ANTHROPIC_API_KEY);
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

let browser: Browser;
let close = () => {};
let question: string;
if (live) {
	const chrome = cdpBrowser({ endpoint: endpoint as string });
	browser = logged(chrome);
	close = () => chrome.close();
	models.setProvider(anthropicProvider());
	question = "Go to example.com and tell me where its link leads. Use read_page rather than screenshots.";
	console.log(`browser: Chrome at ${endpoint}; model: Claude Opus 5.5`);
} else {
	browser = logged(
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
	console.log("browser: fakeBrowser (set GBOT_CDP and ANTHROPIC_API_KEY to use a real Chrome)");
}

const agent = defineAgent({
	name: "browser",
	model: live ? { provider: "anthropic", modelId: "claude-opus-5-5" } : { provider: "faux", modelId: "faux-1" },
	instructions: "You have a web browser. Use the browser tools to read pages and work them. Be brief.",
	extensions: [browserUse({ browser: () => browser })],
});

const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models });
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
	close();
}
