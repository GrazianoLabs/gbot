// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Two users, one machine. Marco is the owner and Ann a member; each asks the agent to show where it works. Marco's
// tools run as the machine's own account; Ann's run as the Linux account gbot-ann, made at her first tool call, in
// working directories under /home/gbot-ann, which only she can read. `computerPerUser: "vm"` would give each user a
// machine of their own instead, and `"shared"` puts everyone on the owner's.
//
// With GBOT_FC=1 on a host prepared by infra/firecracker/setup.sh, the machine is a Firecracker microVM and the
// accounts are real. Otherwise it is testVm(): the same daemon on this machine, where each account gets a directory
// but no account of its own, so the example runs anywhere.
// Uses Claude Haiku 5.5 when ANTHROPIC_API_KEY is set (GBOT_MODEL overrides), otherwise a faux model scripted to run
// `whoami && pwd`.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { firecrackerComputer, firecrackerHostProblem, microvmComputer, testVm } from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { gbotModels, resolveConfig, startGbot } from "@gbot/server";

const data = await mkdtemp(join(tmpdir(), "gbot-user-computers-"));
const firecracker = process.env.GBOT_FC === "1";
if (firecracker) {
	const problem = await firecrackerHostProblem({ image: "rootfs" });
	if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
}
console.log(firecracker ? "machine: Firecracker microVM" : "machine: testVm (set GBOT_FC=1 on a prepared host)");

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const agent = defineAgent({
	name: "family",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions: "You have a Linux computer. When asked where you work, run `whoami && pwd` and report its output.",
	extensions: [CodingTools],
});

function scripted() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const run = () =>
		fauxAssistantMessage(fauxToolCall("bash", { command: "whoami && pwd" }), { stopReason: "toolUse" });
	const report = (context: { messages: { role: string; content: unknown }[] }) => {
		const result = context.messages.findLast((message) => message.role === "toolResult");
		const blocks = (result?.content ?? []) as { type: string; text?: string }[];
		return fauxAssistantMessage(
			`I work as ${blocks
				.map((block) => block.text ?? "")
				.join("")
				.trim()
				.replace("\n", " in ")}`,
		);
	};
	faux.setResponses([run, report, run, report]);
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

const tokens = { server: "server-token-0123456789", marco: "marco-0123456789abcdef", ann: "ann-0123456789abcdefgh" };
const gbot = await startGbot(
	resolveConfig(
		{
			agent,
			storage: data,
			http: { listen: "127.0.0.1:0", token: tokens.server },
			router: { batchMs: 0 },
			memory: false,
			helpers: false,
			review: false,
			feedback: false,
			// One machine for the agent; with computerPerUser "vm", one per user, named <agent>-<user>.
			computer: ({ agent: name }) =>
				firecracker
					? firecrackerComputer({ stateDir: join(data, "vm", name), memMib: 512, idle: "stop" })
					: microvmComputer(testVm({ root: join(data, "machine", name) })),
			computerPerUser: "account",
			users: {
				marco: { role: "owner", token: tokens.marco },
				ann: { role: "member", token: tokens.ann },
			},
		},
		data,
	),
	{ models: live ? await gbotModels() : scripted() },
);

async function ask(user: "marco" | "ann", text: string): Promise<void> {
	const response = await fetch(`${gbot.api.url}/v1/messages?wait=true`, {
		method: "POST",
		headers: { authorization: `Bearer ${tokens[user]}`, "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	const body = (await response.json()) as { text?: string; reason?: string };
	console.log(`${user}: ${text}\n  -> ${(body.text ?? body.reason ?? "").replaceAll(data, "<data>")}`);
}

try {
	await ask("marco", "Where do you work?");
	await ask("ann", "Where do you work?");
} finally {
	await gbot.close();
	await rm(data, { recursive: true, force: true });
}
