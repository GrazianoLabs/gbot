// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Let an agent see a screen and work it with the mouse and keyboard: Claude's computer use, through gbot's ComputerUse
// extension, which runs each action on the agent's computer.
//
// With GBOT_FC=1 and ANTHROPIC_API_KEY on a host where `infra/firecracker/setup.sh desktop` has run, Claude Opus 5.5
// opens Chrome from the panel and browses with the mouse and keyboard on the desktop image of a Firecracker microVM. Otherwise a scripted faux model clicks and types on
// fakeDesktop(), which records the actions and returns plain screenshots, so the example runs anywhere.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import {
	computerUse,
	type Desktop,
	fakeDesktop,
	firecrackerComputer,
	firecrackerHostProblem,
	xdotoolDesktop,
} from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";

const live = process.env.GBOT_FC === "1" && Boolean(process.env.ANTHROPIC_API_KEY);
const data = await mkdtemp(join(tmpdir(), "gbot-computer-use-"));
const models = createModels();

/** Prints each action as it runs, and keeps the last screenshot. */
let lastScreenshot: string | undefined;
function logged(desktop: Desktop): Desktop {
	return new Proxy(desktop, {
		get(target, name: keyof Desktop) {
			const method = target[name] as (...args: unknown[]) => Promise<unknown>;
			return async (...args: unknown[]) => {
				const shown = args
					.slice(0, -1)
					.filter((arg) => arg !== undefined && !(Array.isArray(arg) && arg.length === 0));
				console.log(`action: ${String(name)} ${shown.map((arg) => JSON.stringify(arg)).join(" ")}`.trimEnd());
				const result = await method.apply(target, args);
				if (name === "screenshot") lastScreenshot = result as string;
				return result;
			};
		},
	});
}

let env: Parameters<typeof AgentHost.open>[0]["env"];
let extensions: Parameters<typeof defineAgent>[0]["extensions"];
let close = async () => {};
if (live) {
	const problem = await firecrackerHostProblem({ image: "desktop" });
	if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
	const computer = firecrackerComputer({
		stateDir: join(data, "vm"),
		image: "desktop",
		memMib: 2048,
		onLog: (text) => process.stdout.write(`[computer] ${text}`),
	});
	env = computer;
	close = () => computer.close();
	models.setProvider(anthropicProvider());
	// Only the computer tools, no bash, so Claude works the screen as a person would.
	extensions = [computerUse({ desktop: (api) => logged(xdotoolDesktop(api.env)) })];
	console.log("machine: Firecracker microVM, desktop image; model: Claude Opus 5.5");
} else {
	const desktop = fakeDesktop();
	extensions = [computerUse({ desktop: () => logged(desktop) })];
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		// One batch: look, click the address bar, type, press Return, and look again.
		fauxAssistantMessage(
			[
				fauxToolCall("screenshot", {}),
				fauxToolCall("left_click", { coordinate: [640, 62] }),
				fauxToolCall("type", { text: "example.com" }),
				fauxToolCall("key", { text: "Return" }),
				fauxToolCall("screenshot", {}),
			],
			{ stopReason: "toolUse" },
		),
		(context) => {
			const results = context.messages.filter((message) => message.role === "toolResult");
			const images = results.filter((result) => result.content.some((block) => block.type === "image")).length;
			return fauxAssistantMessage(`I ran ${results.length} actions and looked at the screen ${images} times.`);
		},
	]);
	models.setProvider(faux.provider);
	console.log("machine: fakeDesktop (set GBOT_FC=1 and ANTHROPIC_API_KEY on a prepared host for the real thing)");
}

const agent = defineAgent({
	name: "browser",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions:
		"You have a Linux desktop. Use the computer tools to see the screen and work it with the mouse and keyboard. " +
		"Chrome's launcher is in the panel at the bottom left. Finish each batch of actions with a screenshot.",
	extensions,
});

const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models, env });
try {
	const result = await host.ask(
		"Open Chrome, go to example.com by typing it in the address bar, and tell me the page's first sentence.",
	);
	console.log(result.status === "done" ? `answer: ${result.text}` : `Unanswered: ${result.reason}`);
	for (const [model, usage] of Object.entries((await host.harness.usage(BACKGROUND_CONTEXT)).models)) {
		console.log(
			`usage: ${model}: ${usage.input} input, ${usage.output} output, ${usage.cacheRead} cache-read, ${usage.cacheWrite} cache-write tokens, $${usage.cost.total.toFixed(4)}`,
		);
	}
	if (live && lastScreenshot !== undefined) {
		const path = join(tmpdir(), "gbot-computer-use-last.png");
		await writeFile(path, Buffer.from(lastScreenshot, "base64"));
		console.log(`last screenshot: ${path}`);
	}
} finally {
	await host.close();
	await close();
	await rm(data, { recursive: true, force: true });
}
