// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Give an agent a machine of its own. Its tools (pi-durable's read, write, edit and bash) run there through pi-env's
// daemon; the machine boots at the first tool call. When idle it is saved, memory included, and the next tool call
// restores it with its processes as they were. Here the example saves it on purpose between two questions.
//
// With GBOT_FC=1 on a host prepared by infra/firecracker/setup.sh, the machine is a Firecracker microVM. Otherwise it is
// testVm(): the same daemon and environment on this machine, with no isolation, so the example runs anywhere.
// GBOT_FC_IMAGE=desktop boots the image that `setup.sh desktop` builds, with a screen and Chrome, instead of the tools
// image. GBOT_FC_JAILER=1 runs Firecracker under its jailer, once `setup.sh jailer` has set that up. Several of these
// can run at once, one per tap device.
// Uses Anthropic when ANTHROPIC_API_KEY is set, otherwise a faux model scripted to write a file and run a command.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { firecrackerComputer, firecrackerHostProblem, microvmComputer, testVm } from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";

const data = await mkdtemp(join(tmpdir(), "gbot-vm-computer-"));
const log = (text: string) => process.stdout.write(`[computer] ${text}`);

let computer: ReturnType<typeof microvmComputer>;
if (process.env.GBOT_FC === "1") {
	const image = process.env.GBOT_FC_IMAGE ?? "rootfs";
	// In a chroot and namespaces of its own, as this user, with its memory capped.
	const jailer = process.env.GBOT_FC_JAILER === "1";
	const problem = await firecrackerHostProblem({ image, jailer });
	if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
	// Chrome needs more memory than a shell. The guest takes host memory only as it touches it.
	const memMib = image === "desktop" ? 2048 : 512;
	computer = firecrackerComputer({ stateDir: join(data, "vm"), image, memMib, jailer, onLog: log });
	console.log(`machine: Firecracker microVM, ${image} image${jailer ? ", jailed" : ""}`);
} else {
	computer = microvmComputer(testVm({ root: join(data, "machine") }), { onLog: log });
	console.log("machine: testVm (no Firecracker; set GBOT_FC=1 on a prepared host)");
}

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
} else {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("write", { path: "hello.txt", content: "hello from the agent's computer\n" }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(fauxToolCall("bash", { command: "cat hello.txt && uname -s && pwd" }), {
			stopReason: "toolUse",
		}),
		(context) => {
			const result = context.messages.findLast((message) => message.role === "toolResult");
			const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("");
			return fauxAssistantMessage(`The computer printed:\n${text?.trim()}`);
		},
		// The second question, after the machine was saved: this tool call restores it.
		fauxAssistantMessage(fauxToolCall("bash", { command: "cat hello.txt" }), { stopReason: "toolUse" }),
		(context) => {
			const result = context.messages.findLast((message) => message.role === "toolResult");
			const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("");
			return fauxAssistantMessage(`The file still says: ${text?.trim()}`);
		},
	]);
	models.setProvider(faux.provider);
}

const agent = defineAgent({
	name: "builder",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions:
		"You have a Linux computer. Write hello.txt containing a greeting, then run `cat hello.txt && uname -s && pwd` " +
		"and report its output.",
	extensions: [CodingTools],
});

const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models, env: computer });
try {
	const result = await host.ask("Show me that your computer works.");
	console.log(result.status === "done" ? result.text : `Unanswered: ${result.reason}`);
	// A Firecracker machine took a tap device of its own at its first boot (setup.sh network makes four), and keeps it.
	console.log(`address: ${computer.vm.address ?? "this machine"}`);

	// What the idle timer does after 10 minutes without tool calls, done now.
	await computer.suspend();
	console.log(`suspended: ${computer.suspended}`);
	const again = await host.ask("What does hello.txt say now?");
	console.log(again.status === "done" ? again.text : `Unanswered: ${again.reason}`);
} finally {
	await host.close();
	// close() would save the machine again; this example deletes it, so stop() shuts it down and discards the save.
	await computer.stop();
	await rm(data, { recursive: true, force: true });
}
