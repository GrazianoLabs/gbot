// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A coding agent with a machine of its own: it writes code, runs the tests and commits with git, using pi-durable's
// read, write, edit and bash tools on the agent's computer. Between the two requests the machine is saved, as it is
// after 10 idle minutes, and the second request restores it with the repository as the agent left it.
//
// With GBOT_FC=1 on a host where `infra/firecracker/setup.sh` has run (with its `tools` step, which installs git and
// Node.js in the guest), the machine is a Firecracker microVM; GBOT_FC_JAILER=1 runs it under the jailer. Otherwise it
// is testVm(), the same pi-env environment on this machine with no isolation, which needs git and Node.js here.
// Uses Claude when ANTHROPIC_API_KEY is set, otherwise a faux model scripted to do the same work.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { firecrackerComputer, firecrackerHostProblem, microvmComputer, testVm } from "@gbot/computer";
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";

const data = await mkdtemp(join(tmpdir(), "gbot-coding-agent-"));
const log = (text: string) => process.stdout.write(`[computer] ${text}`);

let computer: ReturnType<typeof microvmComputer>;
if (process.env.GBOT_FC === "1") {
	const jailer = process.env.GBOT_FC_JAILER === "1";
	const problem = await firecrackerHostProblem({ jailer });
	if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
	computer = firecrackerComputer({ stateDir: join(data, "vm"), memMib: 1024, jailer, onLog: log });
	console.log(`machine: Firecracker microVM, tools image${jailer ? ", jailed" : ""}`);
} else {
	computer = microvmComputer(testVm({ root: join(data, "machine") }), { onLog: log });
	console.log("machine: testVm (no Firecracker; set GBOT_FC=1 on a prepared host)");
}

/** The text of the last tool result, which the scripted model reports. */
function lastOutput(context: Context): string {
	const result = context.messages.findLast((message) => message.role === "toolResult");
	return (result?.content.map((block) => (block.type === "text" ? block.text : "")).join("") ?? "").trim();
}

const live = Boolean(process.env.ANTHROPIC_API_KEY);
const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
} else {
	const test = "node --test 2>&1 | grep -E '^# (pass|fail)'";
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		// First request: a module and its test, in one batch, then test and commit.
		fauxAssistantMessage(
			[
				fauxToolCall("write", { path: "calc/math.js", content: "export const sum = (a, b) => a + b;\n" }),
				fauxToolCall("write", {
					path: "calc/math.test.js",
					content:
						'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { sum } from "./math.js";\n\n' +
						'test("sum", () => assert.equal(sum(2, 3), 5));\n',
				}),
				fauxToolCall("write", { path: "calc/package.json", content: '{ "type": "module" }\n' }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			fauxToolCall("bash", {
				command:
					"cd calc && git init -q -b main && git config user.name 'gbot agent' && " +
					`git config user.email agent@example.invalid && ${test} && ` +
					"git add -A && git commit -qm 'Add sum()' && git log --oneline | sed 's/^[0-9a-f]* //'",
			}),
			{ stopReason: "toolUse" },
		),
		(context) => fauxAssistantMessage(`Tests and history:\n${lastOutput(context)}`),
		// Second request, after the machine was saved: the first tool call restores it.
		fauxAssistantMessage(
			[
				fauxToolCall("edit", {
					path: "calc/math.js",
					edits: [
						{
							oldText: "export const sum = (a, b) => a + b;\n",
							newText: "export const sum = (a, b) => a + b;\nexport const product = (a, b) => a * b;\n",
						},
					],
				}),
				fauxToolCall("edit", {
					path: "calc/math.test.js",
					edits: [
						{
							oldText: 'import { sum } from "./math.js";\n',
							newText: 'import { product, sum } from "./math.js";\n',
						},
						{
							oldText: 'test("sum", () => assert.equal(sum(2, 3), 5));\n',
							newText:
								'test("sum", () => assert.equal(sum(2, 3), 5));\ntest("product", () => assert.equal(product(2, 3), 6));\n',
						},
					],
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			fauxToolCall("bash", {
				command: `cd calc && ${test} && git commit -qam 'Add product()' && git log --oneline | sed 's/^[0-9a-f]* //'`,
			}),
			{ stopReason: "toolUse" },
		),
		(context) => fauxAssistantMessage(`Tests and history:\n${lastOutput(context)}`),
	]);
	models.setProvider(faux.provider);
}

const agent = defineAgent({
	name: "coder",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions:
		"You are a coding agent with a Linux computer that has git and Node.js. Work in the directory `calc`, an ES " +
		"module package. Test with `node --test` and commit each change with git as 'gbot agent' " +
		"<agent@example.invalid>. Finish by reporting the test summary and `git log --oneline`. Be brief.",
	extensions: [CodingTools],
});

const host = await AgentHost.open({ agent, storage: new MemoryStorage(), models, env: computer });
try {
	const say = (result: Awaited<ReturnType<typeof host.ask>>) =>
		result.status === "done" ? result.text : `Unanswered: ${result.reason}`;
	console.log(say(await host.ask("Start a git repository in calc with a sum(a, b) function and a test for it.")));

	// What the idle timer does after 10 minutes without tool calls, done now.
	await computer.suspend();
	console.log(`suspended: ${computer.suspended}`);
	console.log(say(await host.ask("Add product(a, b) with a test, and commit it.")));
} finally {
	await host.close();
	await computer.stop(); // shuts the machine down and discards the save, since this example deletes it
	await rm(data, { recursive: true, force: true });
}
