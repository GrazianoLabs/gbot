// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// A real coding agent: Claude gets a small project whose tests fail, on a Firecracker microVM of its own, and has to
// find the bug, fix it, prove the fix with the tests and commit it. Nothing tells it where the bug is. Afterwards this
// program checks the result itself, in the VM: the tests pass, the work tree is clean, and there is a new commit.
//
// Live: GBOT_FC=1 and ANTHROPIC_API_KEY on a host prepared by `infra/firecracker/setup.sh` (the tools image has git and
// Node.js). GBOT_FC_JAILER=1 adds the jailer. The agent's state is in SQLite, so a killed run resumes where it stopped.
// Otherwise a scripted faux model does the same work on testVm(), so the example runs offline and in CI.
//
// GBOT_DATA=<dir> keeps the run in that directory: the agent's SQLite storage, and the VM's disk and the snapshot it
// is saved to at the end. Another run on the same directory continues the conversation on the same machine, where the
// project is left as the last run left it. Without it, the run is in a temporary directory that is deleted at the end.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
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
const data = kept === undefined ? await mkdtemp(join(tmpdir(), "gbot-bugfix-agent-")) : resolve(kept);
if (kept !== undefined) await mkdir(data, { recursive: true });
const log = (text: string) => process.stdout.write(`[computer] ${text}`);

// The project: a duration parser with one bug, committed with its failing tests.
const PROJECT: Record<string, string> = {
	"package.json": '{ "name": "durations", "type": "module", "scripts": { "test": "node --test" } }\n',
	"duration.js": `// Parse durations such as "90s", "5m" or "1h30m" into seconds.
export function parseDuration(text) {
	const trimmed = text.trim();
	const match = /^(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d)s)?$/.exec(trimmed);
	if (trimmed === "" || match === null) throw new Error(\`not a duration: \${text}\`);
	const [, hours = "0", minutes = "0", seconds = "0"] = match;
	return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}
`,
	"duration.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDuration } from "./duration.js";

test("seconds", () => assert.equal(parseDuration("90s"), 90));
test("minutes", () => assert.equal(parseDuration("5m"), 300));
test("hours and minutes", () => assert.equal(parseDuration("1h30m"), 5400));
test("all three", () => assert.equal(parseDuration("2h5m10s"), 7510));
test("rejects nonsense", () => assert.throws(() => parseDuration("soon")));
test("rejects empty text", () => assert.throws(() => parseDuration(" ")));
`,
};

/** Run a command in the VM and return its exit code and output. */
async function sh(env: ExecutionEnv, command: string): Promise<{ code: number; output: string }> {
	let output = "";
	const result = await env.exec(command, { onOutput: (text) => (output += text) }, BACKGROUND_CONTEXT);
	if (!result.ok) throw result.error;
	return { code: result.value.exitCode, output: output.trim() };
}

let computer: MicrovmComputer;
if (process.env.GBOT_FC === "1") {
	const jailer = process.env.GBOT_FC_JAILER === "1";
	const problem = await firecrackerHostProblem({ jailer });
	if (problem !== undefined) throw new Error(`GBOT_FC=1, but ${problem}`);
	computer = firecrackerComputer({ stateDir: join(data, "vm"), memMib: 1024, jailer, onLog: log });
	console.log(`machine: Firecracker microVM, tools image${jailer ? ", jailed" : ""}`);
} else {
	computer = microvmComputer(testVm({ root: join(data, "machine") }), { onLog: log });
	console.log("machine: testVm (set GBOT_FC=1 and ANTHROPIC_API_KEY on a prepared host for the real agent)");
}

const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
	console.log(`model: ${MODEL}`);
} else {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("bash", { command: "cd project && npm test 2>&1 | grep -E '^not ok|^# (pass|fail)'" }),
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage(fauxToolCall("read", { path: "project/duration.js" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(
			fauxToolCall("edit", {
				path: "project/duration.js",
				edits: [{ oldText: "(?:(\\d)s)?", newText: "(?:(\\d+)s)?" }],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			fauxToolCall("bash", {
				command:
					"cd project && npm test 2>&1 | grep -E '^# (pass|fail)' && " +
					"git commit -qam 'Accept seconds with more than one digit' && git log --oneline | wc -l",
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			"The seconds group in the pattern matched one digit only, so `90s` failed. I made it `\\d+`; all 6 tests pass, and I committed the fix.",
		),
	]);
	models.setProvider(faux.provider);
	console.log("model: faux, scripted");
}

const agent = defineAgent({
	name: "bugfix",
	model: live ? { provider: "anthropic", modelId: MODEL } : { provider: "faux", modelId: "faux-1" },
	instructions:
		"You are a careful software engineer with a Linux computer that has git and Node.js. Find the root cause before " +
		"changing code, keep the fix minimal, run the tests to prove it, and commit with a message that says why. " +
		"Answer in two or three sentences.",
	extensions: [CodingTools],
});

const storage = await openNodeSqliteStorage(join(data, "bugfix.sqlite"));
const host = await AgentHost.open({ agent, storage, models, env: computer });
try {
	// Put the project in the agent's working directory, as a git repository with one commit, unless a kept run left it.
	const env = await computer({ conversationId: host.root.id } as never);
	if ((await sh(env, "test -d project/.git")).code === 0) {
		const tests = await sh(env, "cd project && npm test >/dev/null 2>&1; echo $?");
		console.log(`project: kept from the last run, npm test exits ${tests.output.split("\n").at(-1)}`);
	} else {
		for (const [name, content] of Object.entries(PROJECT)) {
			const written = await env.writeFile(`project/${name}`, content, BACKGROUND_CONTEXT);
			if (!written.ok) throw written.error;
		}
		const init = await sh(
			env,
			"cd project && git init -q -b main && git config user.name 'gbot agent' && " +
				"git config user.email agent@example.invalid && git add -A && git commit -qm 'Parse durations' && " +
				"npm test >/dev/null 2>&1; echo $?",
		);
		console.log(`project: committed, npm test exits ${init.output.split("\n").at(-1)}`);
	}

	const started = Date.now();
	const result = await host.ask("The tests in ./project fail. Find out why, fix it, and commit the fix.");
	console.log(`agent: ${result.status === "done" ? result.text : `[unanswered: ${result.reason}]`}`);
	console.log(`took: ${((Date.now() - started) / 1000).toFixed(1)} s`);

	// Check the work, independently of what the agent said.
	const check = await computer({ conversationId: host.root.id } as never);
	const tests = await sh(
		check,
		"cd project && npm test > ../test.log 2>&1; code=$?; grep -E '^# (pass|fail)' ../test.log; exit $code",
	);
	const clean = await sh(check, "cd project && git status --porcelain");
	const commits = await sh(check, "cd project && git log --format=%s");
	const diff = await sh(check, "cd project && git diff HEAD~1 --stat | tail -1");
	console.log(`check: tests ${tests.code === 0 ? "pass" : "FAIL"} (${tests.output.replaceAll("\n", ", ")})`);
	console.log(`check: work tree ${clean.output === "" ? "clean" : `NOT clean:\n${clean.output}`}`);
	console.log(`check: commits: ${commits.output.split("\n").join(" <- ")}`);
	console.log(`check: last commit: ${diff.output}`);
	const ok = tests.code === 0 && clean.output === "" && commits.output.split("\n").length >= 2;
	console.log(ok ? "result: fixed" : "result: NOT fixed");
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
