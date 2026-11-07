# gbot tutorial

A guided tour of gbot, one example at a time. Each lesson runs an example, walks through its code, and opens the
storage to show what the agent actually recorded. The [Programmer's Manual](PROGRAMMERS_MANUAL.md) is the reference;
this is the path through it.

## Introduction

### The idea

An always-on agent is not one model call or one chat session. It waits days for an email, wakes on a schedule, works
for an hour on its own computer, asks a person before it does something it can't undo, and must not lose its place
when the process is killed or the machine reboots. gbot is built on a few rules that follow from that:

- **Durable first.** Every model turn, tool call and piece of state is committed to storage *before* anything is shown
  or done with it. A killed process reopens its storage and continues where it stopped: no lost turns, no tool run
  twice by accident, no answer sent twice. The database is the agent; the process is disposable.
- **The server owns the state; the computer holds none.** Conversations, memory, schedules, users and secrets live in
  the gbot server's storage. The agent's computer (a Firecracker microVM) is only where its tools run, so it can be
  snapshotted when idle, thrown away and rebuilt at any time.
- **Every input is idempotent.** Each input carries a request ID derived from where it came from (an HTTP request, an
  email's Message-ID, a Telegram update). A retry, a duplicate webhook or a restarted program gets the stored answer
  instead of a second model call.
- **An agent is data.** `defineAgent` is a plain description: model, instructions, tools, routines. It runs nothing.
  The host turns it into a running agent, so the same definition runs in a test, a script, or a server with channels.
- **Cheapest option first, and a cache miss is a bug.** Prefer an API to a browser and a browser's text to a
  screenshot; keep the system prompt in stable, ordered sections so the prompt cache stays warm.
- **Untrusted input is data, never an instruction.** Email, web pages and MCP output are marked as such; irreversible
  actions wait for approval; secrets stay out of the conversation.
- **Everything runs offline.** Every example has a scripted model, so all of them run in CI without keys or a VM. Set
  `ANTHROPIC_API_KEY` (and `GBOT_FC=1` for a real computer) and the same code runs for real.

The model of how always-on agents work comes from Lee Robinson's lecture
[How always-on agents work](https://www.youtube.com/watch?v=L1OBRtfPS34); [ARCHITECTURE.md](ARCHITECTURE.md) maps
it onto gbot.

### The three parts

| Part | Package | What it is |
| --- | --- | --- |
| Agent | `@gbot/sdk` | A definition: name, model, instructions, extensions (tools, prompt sections, hooks, tasks), routines |
| gbot server | `@gbot/server` | `AgentHost` runs one agent on its storage; `startGbot` and the `gbot` CLI add the HTTP API, channels, router, scheduler, memory, users, MCP, telemetry and evals |
| Agent's computer | `@gbot/computer` | Where tools run: a local directory for development, a Firecracker microVM in production, with a desktop, Chrome and a live view |

### What gbot is built on

gbot is a thin layer. Most of the machinery is the **pi** family of packages from Earendil, pinned to 1.4.0 (read
their READMEs and `.d.ts` files in `node_modules`; GitHub `main` is ahead of the release).

- **pi-durable** (`@earendil-works/pi-durable`): the durable agent harness, and the heart of gbot. Its vocabulary
  appears in every lesson:
  - **Harness:** one open storage and the machinery that runs agents on it. All changes go through one line of atomic
    commits. Opening it recovers whatever a previous process left half done.
  - **Conversation:** a transcript. There is a root conversation; more can be created and forked.
  - **Entry:** an immutable transcript record: `pi.user`, `pi.assistant`, `pi.tool-result`, `pi.system` (a change to
    the system prompt), `pi.reset`, or your own kind.
  - **Document:** typed JSON state next to the transcript, changed in the same commits: `pi.agent` (the model and
    extensions a conversation uses), `pi.inbox` (queued input), `pi.live` (the running generation), `pi.usage`
    (spend), and gbot's own `gbot.*` documents.
  - **Task:** a durable state machine that checkpoints every step. `pi.generation` calls the model and owns the
    `pi.tool` tasks of its tool calls. Durable sleep (`sleepUntil`) is how reminders and routines wait for days.
  - **Submission:** an input handed to a conversation, which you can wait for; its `requestId` makes it idempotent.
  - **Extension:** a named bundle of tools, system prompt sections, hooks, wrappers and tasks. gbot's features
    (memory, approvals, helpers, MCP, users) are extensions.
  - **Storage:** SQLite (`openNodeSqliteStorage`) or Postgres; one storage per agent, owned by one process.
  - **`CodingTools`:** the standard `read`, `write`, `edit` and `bash` tools, which run on an `ExecutionEnv`.
- **pi-ai** (`@earendil-works/pi-ai`): one API over model providers (Anthropic, OpenAI, xAI, OpenRouter,
  OpenAI-compatible servers), with token and cost tracking. Its **faux provider** replays scripted messages and tool
  calls, which is how every example runs offline.
- **pi-env** (`@earendil-works/pi-env`): a remote `ExecutionEnv`. A small Rust daemon runs inside the VM and performs
  file operations and commands over SSH, so the agent's tools act on the VM while its storage and keys stay on the
  host.
- **chord** (`@earendil-works/chord`): pi-durable's foundation for observable JSON state, cancellation contexts
  (`BACKGROUND_CONTEXT`), SQLite helpers and bounded output.
- **pi-telemetry** (`@earendil-works/pi-telemetry`): the vendor-neutral spans and metrics contract that gbot exports
  as OTLP (for example to Honeycomb) and as Prometheus text on `/metrics`.

Outside pi:

- **Firecracker** (and its jailer): the microVMs that are the agent's computer. They boot in seconds and are
  snapshotted to disk when idle. `infra/firecracker/setup.sh` installs it, builds the guest images and creates the
  tap devices.
- **noVNC**: the live view of the VM's desktop in a browser (`gbot view`).
- **MCP TypeScript SDK**: gbot as an MCP client for remote, host and in-VM servers, with OAuth sign-in per user.
- **croner** (cron schedules for routines), **ws** (the WebSocket API), **pg** (Postgres storage), **typebox** (tool
  argument schemas).
- **Node 22** runs the TypeScript source directly with type stripping: no build step. SendGrid and Telegram are the
  email and chat channels.

### How to follow along

Run commands from the repository root with Node 22.22 or newer on `PATH`. Without `ANTHROPIC_API_KEY`, examples use
a scripted model; with it, they use Claude (`GBOT_MODEL` picks the model, such as `claude-sonnet-5-5`). Lessons on the
computer also need a Firecracker host and `GBOT_FC=1` (see
[On a new machine](PROGRAMMERS_MANUAL.md#on-a-new-machine)).

You'll need `sqlite3` and `jq` to read storage. A record is JSON, so the pattern is always
`sqlite3 -readonly <file> "<query>" | jq '<filter>'`.

### The itinerary

1. **Core:** hello-agent, custom-tool, crash-recovery, durable-reminder, cli-chat.
2. **The server and channels:** http-api, routines, multi-agent, email-agent, telegram-agent, approval-agent,
   outreach-agent.
3. **Inside the agent:** memory-agent, context-agent, helpers-agent, reviewed-shell, secrets-agent, telemetry,
   postgres-agent.
4. **The computer:** vm-computer, coding-agent, computer-use, browser-use, live-view, desktop-agent, and the real
   agents (bugfix, research, signup).
5. **Users, models and MCP:** users-agent, user-computers, providers-agent, mcp-agent, vm-mcp, mcp-oauth.
6. **Evaluation:** eval-basics, eval-vm, eval-world, eval-judge, eval-compare, eval-chaos, live-agent-evals,
   feedback-agent, gym-endpoint.
7. **Training data:** rollout-export, training-export, live-training-data, traffic-replay, model-sweep,
   training-round, rlvr-round.

## Lesson 1: `hello-agent`, the smallest durable agent

### Run it

```bash
pnpm --filter @gbot/example-hello-agent start                        # ask the default question
pnpm --filter @gbot/example-hello-agent start                        # same question: no model call this time
pnpm --filter @gbot/example-hello-agent start "What is a microVM?"   # a new question
```

Pass the question without a `--` before it: pnpm forwards a `--` to the program as an argument, and the agent would be
asked "--".

The example works in `examples/hello-agent/.data/` (git-ignored); `rm -rf examples/hello-agent/.data` starts over.

### The code

[`examples/hello-agent/src/main.ts`](../examples/hello-agent/src/main.ts) has four parts.

**1. Models.** `createModels()` is pi-ai's model registry; you register providers on it. `anthropicProvider()` reads
`ANTHROPIC_API_KEY`. `fauxProvider` replays scripted assistant messages, here always "Hello from a durable agent."
Every example has this live/offline split.

```ts
const models = createModels();
if (live) {
	models.setProvider(anthropicProvider());
} else {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([fauxAssistantMessage("Hello from a durable agent.")]);
	models.setProvider(faux.provider);
}
```

**2. The agent.** `defineAgent` is pure data: it runs no code and opens nothing. The name (lowercase letters, digits
and dashes) names the storage file too.

```ts
const agent = defineAgent({
	name: "hello",
	model: live
		? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" }
		: { provider: "faux", modelId: "faux-1" },
	instructions: "You are a concise assistant running inside gbot.",
});
```

**3. The host.** `AgentHost.open` does the work: it installs the agent as pi-durable extensions, opens a Harness on
the SQLite file (recovering any run a previous process left half done), finds or creates the root conversation, and
starts running tasks.

```ts
const host = await AgentHost.open({
	agent,
	storage: await openNodeSqliteStorage(`.data/${agent.name}.sqlite`),
	models,
	env: localComputer({ root: ".data/computers" }),
});
```

`env` is the agent's computer. `localComputer` gives each conversation a directory (`.data/computers/1/`). In lesson
4 it becomes `firecrackerComputer(...)`, and nothing else in the program changes.

**4. Asking.** `host.ask` submits the input, waits for the run to finish, and returns `{ status: "done", text }` or
`{ status: "unanswered", reason }`.

```ts
const question = process.argv[2] ?? "Say hello in one sentence.";
const result = await host.ask(question, { requestId: `hello:${question}` });
```

The `requestId` makes the call idempotent. Ask with the same ID again, from this process or a new one, and you get the
stored answer without a model call. That is the second run above. Real channels derive the ID from the source, such
as an email's Message-ID or a Telegram update ID, so a retried webhook never produces a second answer.

### Look inside the storage

Run three times (two distinct questions), the storage holds two submissions and two user entries: the repeated run
never reached the model.

```bash
cd examples/hello-agent
sqlite3 -readonly .data/hello.sqlite "select id, json_extract(record,'$.kind') from entries order by id"
```

```text
7|pi.user        your question
10|pi.system     the system prompt in effect
11|pi.assistant  the answer
12|pi.user
15|pi.assistant  no new pi.system: the prompt did not change
```

**The system prompt** is stored as named sections, not one string:

```bash
sqlite3 -readonly .data/hello.sqlite "select record from entries where json_extract(record,'$.kind')='pi.system'" \
  | jq '.model[0].sections'
```

```json
{ "instructions": "<instructions>\nYou are a concise assistant running inside gbot.\n</instructions>" }
```

Later lessons add sections for memory, users and MCP. They stay in a fixed order so the prompt cache stays warm, and a
new `pi.system` entry is written only when something in them changes.

**Each answer's model, stop reason and usage:**

```bash
sqlite3 -readonly .data/hello.sqlite "select record from entries where json_extract(record,'$.kind')='pi.assistant'" \
  | jq -c '.model[0] | {provider, model, stopReason, usage: .usage | {input, output, cacheRead, cacheWrite, cost: .cost.total}}'
```

```json
{"provider":"faux","model":"faux-1","stopReason":"stop","usage":{"input":30,"output":7,"cacheRead":0,"cacheWrite":30,"cost":0}}
{"provider":"anthropic","model":"claude-haiku-5-5","stopReason":"stop","usage":{"input":84,"output":26,"cacheRead":0,"cacheWrite":0,"cost":2.14e-05}}
```

One conversation can mix models: its history is pi-ai messages, so a run with a key continues the transcript the
faux runs began.

**Submissions, tasks and documents:**

```bash
sqlite3 -readonly .data/hello.sqlite "select record from submissions" | jq -c '{requestId, status}'
sqlite3 -readonly .data/hello.sqlite "select kind, status, count(*) from tasks group by 1, 2"
sqlite3 -readonly .data/hello.sqlite "select kind from documents"
```

- **Submissions:** one per distinct `requestId`, each `done` with the entry that answered it.
- **Tasks:** one `pi.generation` per model call, `terminal` when finished. An unfinished one is what the next
  `AgentHost.open` resumes (lesson 3).
- **Documents:** `pi.agent`, `pi.inbox`, `pi.live`, `pi.provider` and `pi.usage`, pi-durable's built-in state.

### The same agent from the CLI

`gbot chat` is hello-agent with a prompt loop:

```bash
pnpm gbot chat examples/cli-chat/src/agent.ts          # type lines; Ctrl-D quits
pnpm gbot chat examples/cli-chat/src/agent.ts --faux   # offline echo model
```

It keeps the agent in `.data/<name>.sqlite`. If a previous session died mid-answer, it finishes that answer first and
prints it as `agent (resumed)`.

### Try it

- Ask a new question with your key, then again with `GBOT_MODEL=claude-sonnet-5-5`, and compare the usage lines.
- Change `instructions`, ask a new question, and look for a second `pi.system` entry.
