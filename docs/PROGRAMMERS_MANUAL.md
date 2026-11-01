# gbot Programmer's Manual

This manual explains how to build agents on gbot. It covers what works in the code today. Features that are designed
but not built yet are marked **Planned** and link to [ARCHITECTURE.md](ARCHITECTURE.md).

Every change to a public API updates this manual and the [examples](../examples/README.md) in the same pull request.

## Contents

1. [What gbot is](#1-what-gbot-is)
2. [Setup](#2-setup)
3. [Concepts](#3-concepts)
4. [Defining an agent](#4-defining-an-agent)
5. [Hosting an agent](#5-hosting-an-agent)
6. [Tools](#6-tools)
7. [Durable tasks](#7-durable-tasks)
8. [Models](#8-models)
9. [The agent's computer](#9-the-agents-computer)
10. [Testing agents](#10-testing-agents)
11. [Durability rules](#11-durability-rules)
12. [API reference](#12-api-reference)
13. [Planned features](#13-planned-features)

## 1. What gbot is

gbot is a server for durable, always-on agents. It follows the system model from Lee Robinson's lecture
[How always-on agents work](https://www.youtube.com/watch?v=L1OBRtfPS34), which has three parts:

- **The agent:** your code. A model, instructions, tools and durable tasks, written with `@gbot/sdk`.
- **The gbot server:** runs the agent loop and owns every piece of state: transcript, tasks, memory, schedules. It is
  built on [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable), which commits each step to
  storage before anything is shown, so a killed process resumes where it stopped. Package: `@gbot/server`.
- **The agent's computer:** a machine the agent's tools run commands and edit files on. It holds no agent state, so it
  can be stopped when idle and rebuilt at any time. Package: `@gbot/computer`.

One gbot server hosts one agent.

## 2. Setup

You need Node.js 22.19 or later and pnpm 10.

```bash
git clone https://github.com/marcoeg/gbot && cd gbot
pnpm install
pnpm check        # lint, typecheck, tests (including every example)
```

Run an example:

```bash
pnpm --filter @gbot/example-hello-agent start
ANTHROPIC_API_KEY=sk-... pnpm --filter @gbot/example-hello-agent start   # with Claude
```

Packages are TypeScript sources run directly by Node's type stripping; there is no build step yet. Import local files
with their `.ts` extension.

pi-durable, pi-ai and chord are pinned to exact versions (1.4.0) because their APIs change without notice. Read the
pi-durable README that ships in `node_modules`, not the one on GitHub `main`, which is ahead of the release: for
example, the release defines tool parameters with `typebox`.

## 3. Concepts

| Term | Meaning | Comes from |
| --- | --- | --- |
| Agent | A definition: name, model, instructions, tools, tasks | `@gbot/sdk` |
| Agent host | One agent opened on one storage, with recovery on open | `@gbot/server` |
| Conversation | A transcript of immutable entries. The agent works in its root conversation | pi-durable |
| Entry | One transcript record: user message, assistant response, tool result, system prompt change | pi-durable |
| Submission | An input you hand to a conversation; you can wait for its answer | pi-durable |
| Run | The turns from one input to its final answer. A turn is one model response plus its tool calls | pi-durable |
| Task | A durable state machine made of phases, checkpointed after every step | pi-durable |
| Storage | Where everything is committed. SQLite for real use, memory for tests | pi-durable |
| Execution environment | The interface tools use to touch files and run processes: the agent's computer | pi-durable |

What happens when you ask the agent something:

```text
ask(text) → submission stored → pi.user entry
  generation task → model call → pi.assistant entry (maybe with tool calls)
    tool task per call → pi.tool-result entry
  generation task → model call → pi.assistant entry (answer) → submission done
```

Each arrow is a commit. If the process dies anywhere in that chain, opening the same storage again continues from the
last commit.

## 4. Defining an agent

```typescript
import { defineAgent } from "@gbot/sdk";

export const assistant = defineAgent({
	name: "assistant",
	model: { provider: "anthropic", modelId: "claude-opus-5-5" },
	instructions: "You are a concise background assistant.",
	tools: [add],          // section 6
	tasks: [Reminder],     // section 7
});
```

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | 1 to 63 lowercase letters, digits or dashes, starting with a letter. Names the agent's extension (`gbot.agent.<name>`) and, by convention, its storage file |
| `model` | yes | `{ provider, modelId }` resolved through pi-ai. Anthropic is the supported provider |
| `instructions` | no | Rendered last in the system prompt. Changing them sends only the change, which keeps the prompt cache warm |
| `tools` | no | Tools made with `defineTool()` |
| `tasks` | no | Durable tasks made with `defineTask()` that the agent can start |
| `extensions` | no | Other pi-durable extensions to select, such as `CodingTools` from `@earendil-works/pi-durable/tools` |

`defineAgent()` validates the name and freezes the definition. gbot turns it into pi-durable agent choices
(`agentChoices()`) and installs its extensions (`agentExtensions()`) when the agent is hosted. The stored conversation
keeps only names; the code is resolved from the definition the current process loaded, so redeploying new tool code
takes effect on the next turn.

## 5. Hosting an agent

```typescript
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { localComputer } from "@gbot/computer";
import { AgentHost } from "@gbot/server";

const models = createModels();
models.setProvider(anthropicProvider()); // reads ANTHROPIC_API_KEY

const host = await AgentHost.open({
	agent: assistant,
	storage: await openNodeSqliteStorage(".data/assistant.sqlite"),
	models,
	env: localComputer({ root: ".data/computers" }),
});

const result = await host.ask("Summarize what changed overnight.", { requestId: "brief-2026-11-01" });
if (result.status === "done") console.log(result.text);
else console.error("unanswered:", result.reason);

await host.close();
```

`AgentHost.open()`:

1. Installs the agent's extensions in a fresh registry.
2. Opens a pi-durable Harness on the storage. Opening recovers any run or task a previous process left unfinished.
3. Creates the root conversation on first use, or finds it, and applies the agent's current choices.
4. Starts the task scheduler.

`ask(text, { requestId })` submits an input and waits for the answer. The `requestId` makes the call idempotent: asking
again with the same ID, even after a restart, returns the same submission instead of a second run. Give every input
that comes from outside (an HTTP request, an email, a Telegram update) a request ID derived from its source ID.

`waitFor(requestId)` waits for an input admitted earlier, for example by a process that crashed before the answer
arrived. Only call it with a request ID you know was submitted: an unknown ID is submitted as a new, empty input.

One process owns a storage at a time. pi-durable does no cross-process locking, so never open the same SQLite file from
two servers.

## 6. Tools

A tool is a function the model can call. Parameters are a JSON Schema built with `typebox`:

```typescript
import { defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";

const add = defineTool({
	name: "add",
	description: "Add two numbers and return the sum.",
	parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
	replay: "safe",
	execute: async ({ a, b }) => ({ output: [{ type: "text", text: String(a + b) }] }),
});
```

Each call runs as its own durable task, and its intent is stored before `execute()` runs. If the process dies mid-call:

- With `replay: "safe"`, the call runs again on reopen. Use it only for calls that are safe to repeat: pure functions,
  reads, idempotent writes.
- Without it, the model gets an `interrupted` error result and decides what to do. Use this for anything with side
  effects, such as sending a message or charging a card.

Throwing from `execute()` gives the model an error result. Write error messages that tell the agent what to do next;
models act on them the way people do.

Keep tool descriptions short and the tool list stable: tools are part of the cached prompt, and adding or removing one
mid-turn invalidates the cache.

Example: [custom-tool](../examples/custom-tool/src/main.ts).

## 7. Durable tasks

A task is work that must finish even across restarts: a reminder, a routine, a long export. It is a state machine of
phases. Each phase ends by committing what happens next.

```typescript
import { defineTask } from "@earendil-works/pi-durable";

const Reminder = defineTask<{ text: string; at: number }, { phase: "wait" } | { phase: "deliver" }, string>({
	name: "examples.reminder",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, context),
		deliver: async (task, runtime, context) => {
			await notifyOnce(task.input.text);
			await runtime.commit(
				() => ({ status: "terminal", outcome: { status: "completed", result: task.input.text } }),
				context,
			);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});
```

List the task in the agent's `tasks`, then start it and, if you need to, wait for it:

```typescript
const id = await host.startTask(Reminder, { text: "stand up", at: Date.now() + 60_000 });
const settled = await host.waitForTask(id); // works from a later process too
```

Rules:

- **Sleep between phases, never inside one.** `runtime.sleepUntil(at, nextCheckpoint)` stores the sleep and ends the
  phase. No process holds the task while it sleeps, and the sleep survives restarts.
- **A phase reruns from its top after a crash.** Put each side effect in its own phase and make it idempotent, for
  example by passing a stable idempotency key to the API you call.
- **Everything a later phase needs goes in the checkpoint.** Local variables do not survive.
- **Name and version are stored with every task.** Keep `name` stable. When you change the input or checkpoint shape,
  raise `version` and add `migrate(input, checkpoint, fromVersion)` so tasks stored by the old code still load.
- **Crash loops stop.** A task that keeps killing its process is parked after `settings.restartLimit` restarts (default
  5). `host.harness.retryTask(id)` runs it again.

Example: [durable-reminder](../examples/durable-reminder/src/main.ts) schedules a reminder, stops the server, and a
second server delivers it on time.

## 8. Models

gbot reaches models through pi-ai. Anthropic is the supported provider:

```typescript
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";

const models = createModels();
models.setProvider(anthropicProvider()); // reads ANTHROPIC_API_KEY
```

The agent's `model` field picks the model: `{ provider: "anthropic", modelId: "claude-opus-5-5" }`. pi-durable retries a
failed model request with backoff, and the backoff is a stored sleep, so it survives restarts too.

## 9. The agent's computer

Tools reach files and processes only through an execution environment, which `AgentHost.open({ env })` supplies per
call.

- **`localComputer({ root })`** (available): gives each conversation its own directory under `root` on the machine
  gbot runs on. There is no isolation, so use it for development and tests only.
- **Firecracker microVM** (**Planned**, milestone 3): one microVM per agent with files, a shell, and Chrome. It boots
  when a tool needs it, is snapshotted and shut down when idle, and offers the user a live view. Firecracker needs a
  Linux host with KVM.

pi-durable's built-in `read`, `write`, `edit` and `bash` tools (the `CodingTools` extension) use this environment. Add
`CodingTools` to the agent's `extensions` to give it a working computer.

## 10. Testing agents

Use pi-ai's faux provider to script the model, and `MemoryStorage` or a temporary SQLite file for storage:

```typescript
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
const models = createModels();
models.setProvider(faux.provider);

faux.setResponses([
	fauxAssistantMessage(fauxToolCall("add", { a: 2, b: 3 }), { stopReason: "toolUse" }),
	(context) => fauxAssistantMessage(`saw ${context.messages.length} messages`), // a factory reads the request
]);
```

Point the agent at `{ provider: "faux", modelId: "faux-1" }`. `faux.state.callCount` tells you how many model calls
were made, which is how the tests check that a restart reused a stored answer.

To test durability, close the host and open a new one on the same SQLite file, as
[packages/server/test/agent-host.test.ts](../packages/server/test/agent-host.test.ts) does.

`test/examples.test.ts` runs every example with the faux model, so `pnpm test` also proves the examples work.

## 11. Durability rules

1. Give every external input a `requestId` derived from its source, so retries never double-answer.
2. Treat any code that runs inside a phase or tool as code that may run twice; make side effects idempotent or mark the
   tool not replay-safe.
3. Store what you need in checkpoints and documents, never in process memory.
4. Keep task and tool names stable; version and migrate tasks when their stored shape changes.
5. One server owns one storage.

## 12. API reference

### `@gbot/sdk`

| Export | Signature | Notes |
| --- | --- | --- |
| `defineAgent` | `(definition: AgentDefinition) => AgentDefinition` | Validates the name, freezes the definition |
| `AgentDefinition` | `{ name, model, instructions?, tools?, tasks?, extensions? }` | Section 4 |
| `agentChoices` | `(agent) => AgentChange` | pi-durable agent choices for a conversation |
| `agentExtensions` | `(agent) => Extension[]` | Every extension to install, in selection order |
| `agentExtension` | `(agent) => Extension` | The agent's own extension, `gbot.agent.<name>`; the same object every call |

### `@gbot/server`

| Export | Signature | Notes |
| --- | --- | --- |
| `AgentHost.open` | `(options: AgentHostOptions, context?) => Promise<AgentHost>` | Section 5 |
| `AgentHostOptions` | `{ agent, storage, models, env?, onReport? }` | `onReport` receives pi-durable failure reports |
| `host.ask` | `(text, { requestId? }?, context?) => Promise<AskResult>` | Idempotent by `requestId` |
| `host.waitFor` | `(requestId, context?) => Promise<AskResult>` | For an input submitted earlier |
| `host.startTask` | `(task, input, context?) => Promise<TaskId>` | Task must be in the agent's `tasks` |
| `host.waitForTask` | `(id, context?) => Promise<SettledTask>` | Works across restarts |
| `host.close` | `(context?) => Promise<void>` | Stops scheduling; unfinished work resumes on the next open |
| `host.harness`, `host.root` | pi-durable `Harness` and root `Conversation` | Full pi-durable API |
| `AskResult` | `{ status: "done", text } \| { status: "unanswered", reason }` | |

### `@gbot/computer`

| Export | Signature | Notes |
| --- | --- | --- |
| `localComputer` | `({ root }) => (target) => Promise<NodeExecutionEnv>` | One directory per conversation; no isolation |

## 13. Planned features

These are designed in [ARCHITECTURE.md](ARCHITECTURE.md) and will be documented here as they land.

| Feature | Milestone |
| --- | --- |
| CLI chat; agent resumes after `kill -9` mid-turn | 2 |
| Firecracker computer with snapshot on idle and live view | 3 |
| HTTP API, router, then email and Telegram channels; cron routines | 4 |
| Layered memory, compaction while the cache is warm, approval gates, NeMo Gym rollout export | 5 |
| Postgres storage, helpers, shell-command auto-review, telemetry | 6 |
| Eval runner, graders, simulated world | 7 |
