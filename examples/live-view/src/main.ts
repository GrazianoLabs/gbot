// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Watch the agent's screen from a browser while it works: startViewServer() serves a page that shows a VNC server's
// screen through noVNC. Viewers only watch: the server drops their mouse and keyboard unless you pass
// `control: true`. The CLI's `gbot view` runs the same server.
//
// A scripted faux model opens Chrome from the panel and types an address, while a scripted viewer watches through the
// page's WebSocket and tries to move the pointer. Offline it all happens on fakeDesktop(), which fakeVncServer() shows
// over VNC. With GBOT_FC=1 on a host where `infra/firecracker/setup.sh desktop` has run, it happens on the desktop VM,
// whose own VNC server the view shows. GBOT_VIEW_HOLD=1 keeps the view up until Ctrl-C, so you can open the link and
// look; GBOT_VIEW_LISTEN sets where it listens (default 127.0.0.1:6080, or a free port offline).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { computerUse, fakeDesktop, fakeVncServer, firecrackerComputer, firecrackerHostProblem } from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { AgentHost, type HostPort, startViewServer } from "@gbot/server";
import { connectViewer } from "./viewer.ts";

const live = process.env.GBOT_FC === "1";
const [listenHost, listenPort] = (process.env.GBOT_VIEW_LISTEN ?? (live ? "127.0.0.1:6080" : "127.0.0.1:0")).split(":");
const cleanup: (() => Promise<void>)[] = [];

try {
	// The agent's computer, and the address of the VNC server that shows its screen.
	let vnc: HostPort;
	let env: Parameters<typeof AgentHost.open>[0]["env"];
	let extensions: Parameters<typeof defineAgent>[0]["extensions"];
	let inputs: (() => number) | undefined; // what the fake VNC server got from viewers
	if (live) {
		const problem = await firecrackerHostProblem({ image: "desktop" });
		if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
		const data = await mkdtemp(join(tmpdir(), "gbot-live-view-"));
		cleanup.push(() => rm(data, { recursive: true, force: true }));
		const computer = firecrackerComputer({ stateDir: join(data, "vm"), image: "desktop", memMib: 2048 });
		cleanup.push(() => computer.close());
		await computer.start();
		env = computer;
		extensions = [computerUse()]; // the VM's screen, through xdotool
		// x11vnc in the desktop image, at the VM's address: another running VM may hold the first tap device
		if (computer.vm.address === undefined) throw new Error(`${computer.vm.name} has no address`);
		vnc = { host: computer.vm.address, port: 5900 };
		console.log("machine: Firecracker microVM, desktop image");
	} else {
		const desktop = fakeDesktop();
		const server = await fakeVncServer(desktop);
		cleanup.push(() => server.close());
		extensions = [computerUse({ desktop: () => desktop })];
		vnc = server;
		inputs = () => server.inputs.length;
		console.log("machine: fakeDesktop, shown by fakeVncServer() (set GBOT_FC=1 on a prepared host for the VM)");
	}

	const view = await startViewServer({ vnc, listen: { host: listenHost, port: Number(listenPort) } });
	cleanup.push(() => view.close());
	console.log(`view: ${view.url} (view only)`);

	// The page connects to this WebSocket; the scripted viewer does the same. x11vnc may still be starting.
	const viewer = await retry(() => connectViewer(`ws://127.0.0.1:${view.port}/websockify?token=${view.token}`));
	cleanup.push(async () => viewer.close());
	console.log(`viewer: watching "${viewer.name}", ${viewer.width}x${viewer.height}`);
	const before = viewer.updates;

	const pause = live ? 3 : 0.2; // Chrome takes a moment to open
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("left_click", { coordinate: [19, 781] }), // the Chrome launcher in the panel
				fauxToolCall("wait", { duration: pause }),
				fauxToolCall("left_click", { coordinate: [540, 62] }), // the address bar
				fauxToolCall("type", { text: "example.com\n" }),
				fauxToolCall("wait", { duration: pause }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("I opened example.com in Chrome."),
		fauxAssistantMessage(fauxToolCall("cursor_position", {}), { stopReason: "toolUse" }),
		(context) => {
			const result = context.messages.findLast((message) => message.role === "toolResult");
			const text = result?.content.find((block) => block.type === "text")?.text;
			return fauxAssistantMessage(`The pointer is at ${text}.`);
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const agent = defineAgent({ name: "watched", model: { provider: "faux", modelId: "faux-1" }, extensions });
	const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models, env });
	cleanup.push(() => host.close());
	const say = (result: Awaited<ReturnType<typeof host.ask>>) =>
		result.status === "done" ? result.text : `[unanswered: ${result.reason}]`;

	console.log(`agent: ${say(await host.ask("Open example.com in Chrome."))}`);
	await viewer.sync();
	console.log(`viewer: saw ${viewer.updates - before - 1} screen updates while the agent worked`);

	viewer.pointer(600, 400, 1); // press the left button at (600, 400)
	viewer.key(0xff0d, true); // press Return
	await viewer.sync();
	console.log("viewer: clicked at (600, 400) and pressed Return");
	if (inputs) console.log(`vnc: got ${inputs()} input events from viewers`);
	console.log(`agent: ${say(await host.ask("Where is the pointer?"))}`);

	if (process.env.GBOT_VIEW_HOLD === "1") {
		console.log("holding the view open; Ctrl-C to stop");
		await new Promise((done) => process.once("SIGINT", done));
	}
} finally {
	for (const close of cleanup.reverse()) await close();
}

async function retry<T>(attempt: () => Promise<T>): Promise<T> {
	for (let tries = 1; ; tries++) {
		try {
			return await attempt();
		} catch (error) {
			if (tries === 20) throw error;
			await new Promise((done) => setTimeout(done, 500));
		}
	}
}
