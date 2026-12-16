// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An eval suite on clean machines: the bug fix from bugfix-agent, and a small script, graded by checking the machine
// itself after the agent is done. Each sample gets its own copy of a machine prepared once per run. With GBOT_FC=1
// that is a Firecracker microVM from the tools image, booted from a copy of the prepared disk; otherwise testVm(),
// which runs the same daemon on this machine. `fauxModels()` is the scripted model for offline runs.
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { defineAgent } from "@gbot/sdk";
import {
	answered,
	computerCheck,
	defineSuite,
	firecrackerMachine,
	testMachine,
	toolCalled,
	toolNotCalled,
} from "@gbot/server";

const firecracker = process.env.GBOT_FC === "1";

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

/** Shell lines that write the project into ./durations as a git repository with one commit. */
function projectScript(): string {
	const files = Object.entries(PROJECT).map(
		([name, content]) => `printf '%s' ${shellQuote(content)} > durations/${name}`,
	);
	return [
		"rm -rf durations && mkdir durations",
		...files,
		"cd durations && git init -q -b main && git -c user.name=gbot -c user.email=gbot@example.invalid add -A",
		"git -c user.name=gbot -c user.email=gbot@example.invalid commit -qm 'Parse durations'",
	].join(" && ");
}

function shellQuote(text: string): string {
	return `'${text.replaceAll("'", "'\\''")}'`;
}

// Prepared once per run: the project, next to every sample's working directory.
const setup = async ({ exec }: { exec: (command: string) => Promise<{ code: number; output: string }> }) => {
	const made = await exec(projectScript());
	if (made.code !== 0) throw new Error(`could not write the project: ${made.output}`);
};

export const agent = defineAgent({
	name: "engineer",
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions:
		"You are a careful software engineer with a Linux computer that has git, Node.js and Python. Find the root " +
		"cause before changing code, keep changes minimal, run the tests to prove them, and commit with a message " +
		"that says why. Answer in two or three sentences.",
	extensions: [CodingTools],
});

export default defineSuite({
	name: "engineer",
	agent,
	machine: firecracker
		? firecrackerMachine({ memMib: 1024, jailer: process.env.GBOT_FC_JAILER === "1", setup })
		: testMachine({ setup }),
	graders: [answered({ required: true })],
	cases: [
		{
			id: "fix-duration",
			input: "The tests in ./project fail. Find out why, fix it, and commit the fix.",
			// Each sample starts from the prepared project, as a clone of its own.
			setup: async ({ exec }) => {
				const cloned = await exec("git clone -q ../durations project");
				if (cloned.code !== 0) throw new Error(cloned.output);
			},
			timeoutMs: 5 * 60_000,
			graders: [
				computerCheck("cd project && npm test 2>&1 | tail -n 8", { name: "tests pass", required: true }),
				computerCheck("cd project && git status --porcelain", { name: "work tree clean", output: /^$/ }),
				computerCheck("cd project && git rev-list --count HEAD", { name: "a new commit", output: /^2$/ }),
				toolCalled("bash"),
			],
		},
		{
			id: "hello-script",
			input: "Write hello.py that prints the sum of the numbers from 1 to 100, then run it.",
			graders: [
				computerCheck("python3 hello.py", { name: "prints 5050", output: /^5050$/, required: true }),
				toolCalled("write", { args: { path: /hello\.py$/ } }),
				// The clone above belongs to the other case's samples: this machine never had one.
				computerCheck("test -d project", { name: "clean machine", exitCode: 1 }),
				toolNotCalled("edit"),
			],
		},
	],
});

/** The offline model: does each case the way Claude does, one step per request. */
export function fauxModels() {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	const step = (context: Context) => {
		const question = text(context.messages.find((message) => message.role === "user")?.content);
		const done = context.messages.filter((message) => message.role === "toolResult").length;
		if (question.includes("hello.py")) {
			const steps = [
				() => tool("write", { path: "hello.py", content: "print(sum(range(1, 101)))\n" }),
				() => tool("bash", { command: "python3 hello.py" }),
				() => fauxAssistantMessage("hello.py prints 5050, the sum of 1 to 100."),
			];
			return (steps[done] ?? (steps[2] as () => ReturnType<typeof fauxAssistantMessage>))();
		}
		const steps = [
			() => tool("bash", { command: "cd project && npm test 2>&1 | grep -E '^not ok|^# (pass|fail)'" }),
			() => tool("read", { path: "project/duration.js" }),
			() =>
				tool("edit", {
					path: "project/duration.js",
					edits: [{ oldText: "(?:(\\d)s)?", newText: "(?:(\\d+)s)?" }],
				}),
			() =>
				tool("bash", {
					command:
						"cd project && npm test 2>&1 | grep -E '^# (pass|fail)' && " +
						"git -c user.name=agent -c user.email=agent@example.invalid commit -qam 'Accept seconds with more than one digit'",
				}),
			() =>
				fauxAssistantMessage(
					"The seconds group matched one digit only, so `90s` failed. I made it `\\d+`; all tests pass, and I committed the fix.",
				),
		];
		return (steps[done] ?? (steps[4] as () => ReturnType<typeof fauxAssistantMessage>))();
	};
	const provider = new Proxy(faux.provider, {
		get(target, key) {
			const value = Reflect.get(target, key);
			if (key === "stream" || key === "streamSimple") {
				return (...args: unknown[]) => {
					if (faux.getPendingResponseCount() === 0) faux.appendResponses([step]);
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const models = createModels();
	models.setProvider(provider);
	return { models, model: { provider: "faux", modelId: "faux-1" } };
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}
