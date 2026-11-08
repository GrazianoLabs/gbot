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

Use Node 22.22 or newer, and run `pnpm install` once at the repository root. Each lesson runs its example from the
example's own directory with `node src/main.ts`: Node runs the TypeScript directly, with no build step. (From the root,
`pnpm --filter @gbot/example-<name> start` does the same; pass arguments without a `--`, which pnpm would hand to the
program.) Without `ANTHROPIC_API_KEY`, examples use
a scripted model; with it, they use Claude (`GBOT_MODEL` picks the model, such as `claude-sonnet-5-5`). Lessons on the
computer also need a Firecracker host and `GBOT_FC=1` (see
[On a new machine](PROGRAMMERS_MANUAL.md#on-a-new-machine)).

Node 22 prints `ExperimentalWarning: SQLite is an experimental feature` the first time a program opens storage. It is
harmless (gbot's SQLite storage uses Node's built-in `node:sqlite`); to hide it, add this to `~/.bashrc`:

```bash
export NODE_OPTIONS=--disable-warning=ExperimentalWarning
```

The `gbot` command is `packages/server/src/cli.ts`. `pnpm gbot ...` runs it from the repository root; from anywhere
else, an alias is shorter:

```bash
alias gbot="node ~/Development/gbot/packages/server/src/cli.ts"   # add it to ~/.bashrc too
```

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

In the `examples/hello-agent` directory:

```bash
node src/main.ts                          # ask the default question
node src/main.ts                          # same question: no model call this time
node src/main.ts "What is a microVM?"     # a new question
```

The example keeps its storage in `.data/` in the directory it runs from (git-ignored, never deleted for you);
`rm -rf .data` starts over.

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

## Lesson 2: `custom-tool`, giving the agent a tool

### Run it

In the `examples/custom-tool` directory:

```bash
node src/main.ts
```

```text
tool add(2, 3)
2 + 3 = 5
```

The first line is printed by the tool itself, the second is the model's answer. Offline, the scripted model asks for
`add(2, 3)` and then answers from the result; with a key, Claude decides to call the tool on its own. The storage is
`.data/calculator.sqlite`, kept between runs.

### The code

[`examples/custom-tool/src/main.ts`](../examples/custom-tool/src/main.ts) adds one thing to lesson 1: a tool.

```ts
const add = defineTool({
	name: "add",
	description: "Add two numbers and return the sum.",
	parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
	replay: "safe",
	execute: async ({ a, b }) => {
		console.log(`tool add(${a}, ${b})`);
		return { output: [{ type: "text", text: String(a + b) }] };
	},
});
```

- **`defineTool`** comes from pi-durable. `name` and `description` are what the model reads to decide when to call
  it, so write them for the model.
- **`parameters`** is a JSON Schema built with typebox. The Harness validates the model's arguments against it before
  `execute()` runs, and types `{ a, b }` from it. Invalid arguments never reach your code: the model gets an error
  result and tries again.
- **`execute`** returns `output`, a list of content blocks (text or images) that becomes the tool result the model
  sees. Throwing gives the model an error result, so write error messages that say what to do next.
- **`replay: "safe"`** is the durability decision, below.

The agent gets the tool with `tools: [add]`. gbot installs an agent's own tools as an extension named
`gbot.agent.<name>`, here `gbot.agent.calculator`. Lesson 1's `CodingTools` and later `browserUse(...)` are
extensions too, passed in `extensions: [...]`.

The faux model shows how a turn with a tool works. It is scripted with two responses: the first asks for the tool
(`stopReason: "toolUse"`), and the second is a function that reads the tool result from the context it is sent, just as
a real model does.

### A tool call is a durable task

One answer with a tool call is two model calls and one tool call, each its own task:

```text
pi.user                                   "What is 2 + 3?"
pi.generation  → pi.assistant             tool call add({ a: 2, b: 3 }), stopReason toolUse
  pi.tool      → pi.tool-result           "5"   (the tool task is owned by the generation, which waits for it)
pi.generation  → pi.assistant             "2 + 3 = 5"
```

Before `execute()` runs, the tool task stores its **intent**: the final arguments and the replay policy (its
checkpoint is `{ phase: "execute", arguments, replay }`). If the process dies after that, the next `AgentHost.open`
finds the task in that phase and applies the policy:

- **`replay: "safe"`:** `execute()` runs again. Right for pure functions, reads and idempotent writes.
- **No `replay` (the default, unsafe):** `execute()` does not run again. The model gets an `interrupted` error result,
  with any output committed so far, and decides what to do: check whether the email went out, ask the user, try
  again.

The default protects you: a tool that sends an email or charges a card is never run twice behind your back. Mark a tool
safe only when running it twice does no harm. Lesson 3 kills a process mid-turn to show recovery.

### Look inside the storage

```bash
sqlite3 -readonly .data/calculator.sqlite "select id, json_extract(record,'$.kind') from entries order by id"
```

```text
7|pi.user
10|pi.system
11|pi.assistant
13|pi.tool-result
15|pi.assistant
```

**The tool's schema** is part of the system prompt, in `toolsAdded` of the `pi.system` entry:

```bash
sqlite3 -readonly .data/calculator.sqlite "select record from entries where json_extract(record,'$.kind')='pi.system'" \
  | jq -c '.model[0].toolsAdded'
```

```json
[{"name":"add","description":"Add two numbers and return the sum.","parameters":{"type":"object","required":["a","b"],"properties":{"a":{"type":"number"},"b":{"type":"number"}}}}]
```

Like the sections, tools are recorded as changes: a new `pi.system` entry appears only when a tool is added or
removed. Keep the tool list stable, since changing it invalidates the prompt cache.

**The call and its result**, linked by the call ID:

```bash
sqlite3 -readonly .data/calculator.sqlite "select record from entries where json_extract(record,'$.kind')='pi.assistant'" \
  | jq -c '.model[0] | {stopReason, content}'
sqlite3 -readonly .data/calculator.sqlite "select record from entries where json_extract(record,'$.kind')='pi.tool-result'" \
  | jq -c '.model[0] | {toolCallId, toolName, content, isError, durationMs}'
```

```json
{"stopReason":"toolUse","content":[{"type":"toolCall","id":"tool:1794073683772:ke56okoo8ts","name":"add","arguments":{"a":2,"b":3}}]}
{"stopReason":"stop","content":[{"type":"text","text":"2 + 3 = 5"}]}
{"toolCallId":"tool:1794073683772:ke56okoo8ts","toolName":"add","content":[{"type":"text","text":"5"}],"isError":false,"durationMs":2}
```

**The tasks**, and who owns whom:

```bash
sqlite3 -readonly .data/calculator.sqlite "select record from tasks" | jq -c '{id, kind, owner, input}'
```

```json
{"id":9,"kind":"pi.generation","owner":null,"input":{}}
{"id":12,"kind":"pi.tool","owner":9,"input":{"kind":"model","assistant":11,"callId":"tool:1794073683772:ke56okoo8ts"}}
{"id":14,"kind":"pi.generation","owner":null,"input":{}}
```

Generation 9 wrote the tool call (entry 11) and owns tool task 12, which wrote the result (entry 13). Generation 14
answered. Once a task finishes, its state holds only the outcome:

```bash
sqlite3 -readonly .data/calculator.sqlite "select record from tasks where kind='\"pi.tool\"'" | jq -c '.state'
```

```json
{"status":"terminal","outcome":{"status":"completed","result":{"kind":"model","entryId":13}}}
```

### Read the whole history

The history is the conversation's entries. This prints one line per entry, with tool calls and the model that wrote
each answer, and works on every example's storage:

```bash
sqlite3 -readonly .data/calculator.sqlite "select record from entries order by id" | jq -r '.model[0] as $m | "\(.id)\t\(.kind | sub("pi\\.";""))\t" + (if ($m.content|type)=="string" then $m.content else ([$m.content[]? | if .type=="text" then .text elif .type=="toolCall" then "→ \(.name)(\(.arguments|tostring))" else empty end] | join(" ")) end) + (if $m.model then "   [\($m.model)]" else "" end)'
```

`system` lines are empty: they hold prompt sections and tools, not text. The model is sent the entries from the
newest `pi.reset` onward; with none, that is all of them, which matters below.

### The model decides when to call a tool

Run it once offline (`ANTHROPIC_API_KEY= node src/main.ts`), then once with your key, on the same storage. The second
run prints no `tool add` line:

```text
24  user         What is 2 + 3?
27  assistant    → add({"a":2,"b":3})   [faux-1]
29  tool-result  5
31  assistant    2 + 3 = 5   [faux-1]
32  user         What is 2 + 3?
35  assistant    2 + 3 = 5   [claude-haiku-5-5]
```

The question was already answered in the history it was sent, so Claude answered without the tool, although the
instructions say "Use the add tool for arithmetic". Now change the question in `src/main.ts` to one the history
doesn't answer:

```ts
const result = await host.ask("What is 27777.8e2 + 3?");
```

```text
tool add(2777780, 3)
27777.8e2 + 3 = 2777780 + 3 = 2777783
```

```text
36  user         What is 27777.8e2 + 3?
39  assistant    → add({"a":2777780,"b":3})   [claude-haiku-5-5]
41  tool-result  2777783
43  assistant    27777.8e2 + 3 = 2777780 + 3 = 2777783   [claude-haiku-5-5]
```

What this shows:

- **A tool call is the model's choice.** Instructions make it likely, not certain. Something that must happen every
  time, such as a check or an approval, belongs in code: hooks and wrappers, later in the tour.
- **History changes behaviour.** A long-lived conversation remembers; `rm -rf .data` starts with none.
- **The model prepares the arguments.** It turned `27777.8e2` into `2777780` itself, because the schema asks for a
  JSON number; the tool only guarantees the addition. To have the tool parse the notation, take `Type.String()` and
  parse it in `execute()`.
- **Call IDs come from the provider:** Anthropic's `toolu_...` here, the faux provider's `tool:...` offline.

`git checkout src/main.ts` puts the question back.

### Try it

- Ask a question that needs more than one call: change it to "What is 2 + 3 + 4?" and count the `pi.tool` tasks.
- Make `execute()` throw for negative numbers (`throw new Error("add takes non-negative numbers; ...")`), ask
  "What is -2 + 3?", and read the `pi.tool-result` with `isError: true`.

## Lesson 3: `crash-recovery`, surviving `kill -9`

### Run it

In the `examples/crash-recovery` directory:

```bash
node src/main.ts
```

```text
server 1 killed with SIGKILL in the middle of the deploy tool call
server 2 found 1 unanswered input(s): deploy-1
answer: Done: deployed build 42.
```

This example always uses the scripted model, even with a key: the point is the crash, and a scripted model makes its
timing exact. It deletes `.data/crash-demo.sqlite` at the start of each run, so every run starts clean.

### The code

[`examples/crash-recovery/src/main.ts`](../examples/crash-recovery/src/main.ts) is one file playing two processes.

**Server 1** is the same file started as a child process with `--server`. It asks the agent to deploy, the model calls
the `deploy` tool, and the tool hangs:

```ts
execute: async () => {
	if (isServer) {
		console.log("TOOL_STARTED");
		return new Promise<never>(() => {}); // hang until killed
	}
	return { output: [{ type: "text", text: "deployed build 42" }] };
},
```

**The parent** waits for `TOOL_STARTED` and kills server 1 with `SIGKILL`: no shutdown handler, no `finally`, no
chance to save anything. Exactly what a power cut or the OOM killer does.

**Server 2** opens the same storage with a new `AgentHost`. Opening recovers the unfinished run on its own; the program
only looks at what is in flight and waits for it:

```ts
const pending = await host.pending(); // inputs accepted but not answered yet
for (const input of pending) {
	const result = await host.waitForSubmission(input.submissionId);
	console.log(`answer: ${result.status === "done" ? result.text : result.reason}`);
}
```

The model is not asked again for the tool call: server 2's scripted model has only one response, the final answer. The
run continues at the tool call, which `replay: "safe"` lets run again, and this time it returns "deployed build 42".

The agent definition must be the same in both processes. The storage records the agent's extensions and tools by name,
and the new process resolves them against what it installed. Only what a tool does may differ (here, hang or not).

### Look at the storage at the moment of the crash

After a full run, every task is finished, and each one holds only its outcome:

```bash
sqlite3 -readonly .data/crash-demo.sqlite "select record from tasks" | jq -c '{id, kind, state}'
```

```json
{"id":9,"kind":"pi.generation","state":{"status":"terminal","outcome":{"status":"completed","result":{"entryId":11}}}}
{"id":12,"kind":"pi.tool","state":{"status":"terminal","outcome":{"status":"completed","result":{"kind":"model","entryId":13}}}}
{"id":14,"kind":"pi.generation","state":{"status":"terminal","outcome":{"status":"completed","result":{"entryId":15}}}}
```

To see what server 2 found, run the two halves separately. `--crash` stops right after the kill, before server 2
starts:

```bash
node src/main.ts --crash
```

```text
server 1 killed with SIGKILL in the middle of the deploy tool call
stopped before server 2: .data/crash-demo.sqlite is as the crash left it; --recover finishes the run
```

Now look:

```bash
sqlite3 -readonly .data/crash-demo.sqlite "select id, kind, status from tasks"
```

```text
9|"pi.generation"|waiting
12|"pi.tool"|running
```

```bash
sqlite3 -readonly .data/crash-demo.sqlite "select record from tasks" | jq -c '{id, kind, state}'
```

```json
{"id":9,"kind":"pi.generation","state":{"status":"waiting","checkpoint":{"phase":"tools","assistant":11,"tools":[12],"pending":[]},"on":[12],"policy":"allSettled"}}
{"id":12,"kind":"pi.tool","state":{"status":"running","checkpoint":{"phase":"execute","arguments":{},"replay":"safe"}}}
```

This is the whole recovery story:

- **Tool task 12** is `running` with the checkpoint `{ phase: "execute", arguments, replay: "safe" }`: its intent was
  committed before `execute()` started. On reopen, the Harness finds it in that phase and applies the replay policy.
- **Generation 9** is `waiting` on task 12 (`on: [12]`, `policy: "allSettled"`), at the checkpoint after it wrote the
  tool call (entry 11). When task 12 settles, it hands the run to a new generation, which writes the answer.
- **The submission** is still `placed`, not `done`, so `host.pending()` lists it:

```bash
sqlite3 -readonly .data/crash-demo.sqlite "select record from submissions" | jq -c '{requestId, status}'
```

```json
{"requestId":"deploy-1","status":"placed"}
```

- **`pi.live`**, the document a UI watches, shows the run and its tool as `running`:

```bash
sqlite3 -readonly .data/crash-demo.sqlite "select r.seq, r.content from document_revisions r join documents d on d.id = r.document_id where d.kind = '\"pi.live\"' order by r.seq"
```

```text
6|{"run":{"taskId":9,"inputs":[8]},"tools":[{"callId":"tool:1794090264106:swjo0tjv66i","name":"deploy","taskId":12,"status":"pending"}]}
8|[["s",["tools",0,"status"],"running"]]
```

Documents are stored as a base and then deltas: revision 8 sets `tools[0].status` to `running`.

Then run server 2 alone on that storage. It doesn't start or kill anything; it only opens the file:

```bash
node src/main.ts --recover
```

```text
server 2 found 1 unanswered input(s): deploy-1
answer: Done: deployed build 42.
```

Query the tasks again: all three are `terminal`, and task 14, the generation that wrote the answer, is new. A second
`--recover` finds 0 unanswered inputs: there is nothing left to do. A plain `node src/main.ts` deletes the storage
first and does both halves in one go.

### The same crash without `replay: "safe"`

Delete the line `replay: "safe",` from the `deploy` tool and run again:

```text
server 1 killed with SIGKILL in the middle of the deploy tool call
server 2 found 1 unanswered input(s): deploy-1
answer: Done: <harness>
[error] Tool deploy was interrupted and may have partially run
</harness>.
```

Server 2 did not run `deploy` again. The tool result is an error the Harness wrote itself:

```bash
sqlite3 -readonly .data/crash-demo.sqlite "select record from entries where json_extract(record,'$.kind')='pi.tool-result'" \
  | jq -c '{result: .model[0] | {content, isError}, data}'
```

```json
{"result":{"content":[{"type":"text","text":"<harness>\n[error] Tool deploy was interrupted and may have partially run\n</harness>"}],"isError":true},"data":{"diagnostics":[{"severity":"error","code":"interrupted","message":"Tool deploy was interrupted and may have partially run"}]}}
```

The scripted model just echoes it. A real model reads "may have partially run" and decides: check whether the
deploy happened, ask, or try again. That is the right default for anything with side effects. `git checkout
src/main.ts` restores the example.

### What recovers, and what doesn't

- **Recovered:** every input that was accepted (its submission is stored before `ask` returns anything), every model
  response that was stored, every finished tool call, and the position of the run. Nothing finished is redone, and
  the model is not asked again for what it already answered.
- **Redone:** a model request in flight when the process died (its response was never stored, so it is requested
  again), and a replay-safe tool that was running.
- **Not redone:** an unsafe tool that was running. The model gets the `interrupted` result.
- **Your own code outside tools** (here, the parent's loop) is not durable: server 2 had to ask `pending()` what to
  wait for. In a gbot server, the server does that for you on start, and replies to channels are durable deliveries
  that retry across restarts (lesson 6 onward).

### Try it

- Compare the tool task's times: `sqlite3 -readonly .data/crash-demo.sqlite "select record from tasks" | jq -c
  '{id, kind, startedAt, endedAt}'`. Task 12 started in server 1 and ended in server 2: one task, two processes.
- Run `node src/main.ts` a few times and read the history with the command from lesson 2. Each run starts from an
  empty file, so the history is always the same five entries.

## Lesson 4: `durable-reminder`, a task that sleeps in storage

### Run it

In the `examples/durable-reminder` directory:

```bash
node src/main.ts
```

```text
scheduled for 2:59:30 PM; server 1 stopped
reminder: stand up and stretch
server 2 finished the task: completed
```

Server 1 schedules a reminder 1.5 s ahead and stops. Server 2 opens the same storage, and the reminder fires on time
in a process that never scheduled it. No model is involved: this lesson is about pi-durable's tasks on their own.

### The code

[`examples/durable-reminder/src/main.ts`](../examples/durable-reminder/src/main.ts) defines its own task. Lessons 2
and 3 used the built-in `pi.generation` and `pi.tool`; this is the same machinery for your own work.

```ts
const Reminder = defineTask<{ text: string; at: number }, Checkpoint, string>({
	name: REMINDER, // "examples.reminder"
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, context),
		deliver: async (task, runtime, context) => {
			console.log(`reminder: ${task.input.text}`);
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

- **A task is a state machine.** Its type parameters are the input (`{ text, at }`), the checkpoint (which phase it is
  in, plus anything a later phase needs) and the result (`string`).
- **Each phase is a function** that ends by committing the next state: another checkpoint, a sleep, or `terminal`.
- **`sleepUntil(at, { phase: "deliver" })`** commits "sleeping until `at`, then resume at `deliver`" and ends the
  phase. No process holds the task while it sleeps; it is a row in the database.
- **`name` and `version`** are stored with the task, so a later process (or later code) finds its definition. Raise
  `version` and add `migrate` when the input or checkpoint shape changes.
- **`abort`** says how to end the task if it is cancelled.

The agent lists the task in `tasks: [Reminder]`, which installs it with the agent. Then:

```ts
const id = await first.startTask(Reminder, { text: "stand up and stretch", at });
// ...a different process, later:
const settled = await second.waitForTask(id);
```

`startTask` creates the task in one commit, owned by the root conversation. `waitForTask` works on a task any earlier
process created.

### Stop in between

`--schedule <seconds>` runs server 1 alone: it schedules the reminder that many seconds ahead, waits until the sleep
is committed, and exits. `--wake` runs server 2 alone on that storage.

```bash
node src/main.ts --schedule 60
```

```text
scheduled for 3:01:59 PM; server 1 stopped
no process holds the reminder now; --wake opens .data/reminders.sqlite again
```

Nothing is running now. The reminder is one row:

```bash
sqlite3 -readonly .data/reminders.sqlite "select record from tasks" | jq -c '{id, kind, input, state}'
```

```json
{"id":7,"kind":"examples.reminder","input":{"text":"stand up and stretch","at":1794092519747},"state":{"status":"sleeping","checkpoint":{"phase":"deliver"},"until":1794092519747}}
```

`status: "sleeping"`, `until` (epoch milliseconds) and the checkpoint to resume at are all a new process needs. There
are no entries: no conversation happened (`select count(*) from entries` is 0).

**Wake it before it is due:** run `node src/main.ts --wake` within the 60 seconds. Server 2 finds the sleeping task,
waits, and delivers on time:

```text
server 2 found a reminder due at 3:00:09 PM: waiting
reminder: stand up and stretch
server 2 finished the task: completed
```

**Wake it late:** schedule again, wait past the due time with no process running, then `--wake`:

```bash
node src/main.ts --schedule 3; sleep 10; node src/main.ts --wake
```

```text
scheduled for 2:59:36 PM; server 1 stopped
no process holds the reminder now; --wake opens .data/reminders.sqlite again
server 2 found a reminder due at 2:59:36 PM: 6 s overdue
reminder: stand up and stretch
server 2 finished the task: completed
```

The reminder was not lost, but it fired late: nothing fires while no process has the storage open. As soon as one
opens it, the overdue sleep wakes (its state goes from `sleeping` to `pending` at `deliver`), and the task runs. A
third `--wake` finds nothing: the task is `terminal`.

### Why this needs a server

Durable means the reminder survives any number of restarts and is never lost. It does not mean it fires on time: that
needs a process with the storage open when the time comes. That process is `gbot serve`, lesson 6. Routines (cron
prompts, lesson 7) and the agent's own `schedule` tool are built on exactly this kind of sleeping task, and the server
catches up on the ones it missed while it was down.

### Rules for your own tasks

- **Sleep between phases, never inside one.** A `setTimeout` inside a phase dies with the process; `sleepUntil` is
  stored.
- **A phase reruns from its top after a crash.** `deliver` would print twice if the process died between the
  `console.log` and the commit. Put each side effect in its own phase and make it idempotent, for example with an
  idempotency key on the API you call.
- **Everything a later phase needs goes in the input or the checkpoint.** Local variables do not survive.

### Try it

- See why one process must own a storage. Schedule a reminder 60 s ahead and run `--wake` in two terminals at once.
  Both print `reminder: stand up and stretch`: the side effect runs twice. Whichever commits second fails with
  `SessionFailed: Session failed after a storage error`, caused by `Task 7 is already terminal`. Nothing stops a
  second process from opening the file; gbot relies on you running one process per storage (one `gbot serve`).
- Look at the tasks of lesson 1's `hello.sqlite` again: `pi.generation` tasks are the same kind of record as this
  reminder.

## Lesson 5: `cli-chat`, talking to an agent with `gbot chat`

### Run it

In the `examples/cli-chat` directory. `gbot` is an alias (see [How to follow along](#how-to-follow-along)); define it
first if your shell says `gbot: command not found`:

```bash
alias gbot="node ~/Development/gbot/packages/server/src/cli.ts"
gbot chat src/agent.ts          # Claude Haiku (needs ANTHROPIC_API_KEY); GBOT_MODEL picks another
gbot chat src/agent.ts --faux   # offline: an echo model that repeats what you type
```

```text
gbot: chat ready, storage /home/marco/Development/gbot/examples/cli-chat/.data/chat.sqlite. Type a message; Ctrl-D to quit.
you> hello
agent> echo: hello
you> what can you do?
agent> echo: what can you do?
```

Type a line, get the answer; Ctrl-D quits. Without the alias: `node ../../packages/server/src/cli.ts chat src/agent.ts`.

### The code

The example is only an agent module, [`examples/cli-chat/src/agent.ts`](../examples/cli-chat/src/agent.ts):

```ts
export default defineAgent({
	name: "chat",
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	instructions: "You are a concise assistant running inside gbot. Answer in one or two sentences.",
});
```

No models, no storage, no host: `gbot chat` supplies them. This is the split gbot is built around. The agent module
says *what* the agent is; the CLI (and later `gbot serve` and its config file) decides *where and how* it runs:

| | Lessons 1 to 4 | `gbot chat` |
| --- | --- | --- |
| Models | `createModels()` and a provider, in your code | Anthropic from `ANTHROPIC_API_KEY`, or `--faux` |
| Storage | `openNodeSqliteStorage(...)` | `<--data, default .data>/<agent name>.sqlite`, relative to where you run it |
| Computer | `localComputer(...)` or none | a local directory, `.data/computer/<conversation>/` |
| Request IDs | yours (`hello:<question>`) | `cli:<random UUID>` per line, so typing the same line twice asks twice |
| Extensions | only the agent's own | the server's: messaging, schedules, helpers, memory, output offloading, feedback |

### What the server's extensions add

`gbot chat` hosts the agent with the same extensions `gbot serve` uses, so the agent has more than you gave it. The
system prompt shows them:

```bash
sqlite3 -readonly .data/chat.sqlite "select record from entries where json_extract(record,'$.kind')='pi.system'" \
  | jq -c '{sections: (.model[0].sections | keys), tools: [.model[0].toolsAdded[]?.name]}'
```

```json
{"sections":["instructions","memory"],"tools":["send_to_user","schedule","helper","memory_profile","memory_log","scratchpad_set","note_save","note_delete","memory_search","note_read","skill_load","skill_save","output_read"]}
```

- `send_to_user`: the agent's way to message you through a channel (lesson 6 onward).
- `schedule`: reminders and routines, durable sleeping tasks as in lesson 4.
- `helper`: sub-agents in child conversations (lesson 15).
- `memory_*`, `note_*`, `scratchpad_set`, `skill_*` and the `memory` section: layered memory (lesson 13).
- `output_read`: tool output over 8 KB is stored in a file and read back in pieces (lesson 14).

Each comes back in its own lesson. With Claude, ask "what tools do you have?" and it will list them.

### Rate an answer

`/good` and `/bad`, with an optional note, rate the last answer:

```text
you> rate this
agent> echo: rate this
you> /good short and right
feedback> thumbs up on the last answer
```

The rating is stored in the `gbot.feedback` document, keyed by the answer's entry:

```bash
sqlite3 -readonly .data/chat.sqlite "select r.content from document_revisions r join documents d on d.id = r.document_id where d.kind = '\"gbot.feedback\"' order by r.seq"
```

```json
{"turns":{"entry:19":{"ref":{"entry":19},"signals":[{"score":1,"kind":"explicit","source":"chat","weight":1,"at":"2026-11-08T00:42:24.017Z","note":"short and right"}]}},"judged":[]}
```

Ratings become rewards for evaluation and training data (stages 6 and 7). Corrections count too: a reply that looks
like one ("no, that's wrong ...") is recorded as implicit feedback with score 0 on the answer before it.

Type `/good` only after the answer has arrived. Lines are read while the agent works, so with input piped in (`printf
'hello\n/good\n' | gbot chat ...`), `/good` arrives before the first answer and gets `feedback> no answer to rate yet`.

### Kill it mid-answer

`gbot chat` is a durable host like lessons 1 to 4, and it shows it. With Claude, ask something with a long answer
("Explain how Firecracker snapshots work, in detail"), and while it is thinking kill the process from another terminal:

```bash
pkill -9 -f "cli.ts chat"
```

Chat's line editor puts the terminal in raw mode, with its own echo, and a SIGKILL gives it no chance to switch back:
what you type in that terminal is invisible until you run `stty sane` (type it blind and press Enter) or `reset`.

The input was stored when you pressed Enter (the submission is `placed`, a `pi.generation` task `pending`). Start
`gbot chat src/agent.ts` again: before the prompt, it finishes that run and prints the answer with the request ID of
the line you typed:

```text
gbot: chat ready, storage .../chat.sqlite. Type a message; Ctrl-D to quit.
agent (resumed cli:9b3f0034-012b-44b5-ac43-f1bbca8c0bee)> echo: kill me
```

(That output is from the echo model, killed 20 ms after the line was sent; with Claude you have seconds.) This is
`host.pending()` and `waitForSubmission()` from lesson 3, done for you.

### The rest of `gbot chat`

- **One conversation, kept.** Each start continues the same conversation in the same storage. Read it with the history
  command from lesson 2; `rm -rf .data` starts over.
- **`--data <dir>`** keeps the storage elsewhere, for example one directory per experiment.
- **With a config file** (`gbot chat --config gbot.config.ts`, from lesson 6), chat talks to the config's agent, with
  its model, computer, memory, MCP servers and approvals, and `--agent <name>` picks one of several. While a server
  is stopped, chat can open its storage; never run both on one storage at once (lesson 4).
- **Approvals:** when a tool needs approval, chat prints `approval> ...` and you answer `approve <code>` or `deny
  <code>` (lesson 11).
- **`/compact`** summarizes the conversation so far, with optional instructions (`/compact keep the numbers`); it
  takes effect at the next turn (lesson 14).
- `gbot --help` lists every command: `serve`, `chat`, `view`, `export` and `eval`.

### Try it: eight things to ask it

These need Claude (no `--faux`): the echo model never calls a tool. Each one exercises a different part of gbot, and
after each you can see in storage what the agent did. This lists every tool call it made:

```bash
sqlite3 -readonly .data/chat.sqlite "select record from entries order by id" | jq -r '.model[0].content | if type=="array" then .[] | select(.type=="toolCall") | "\(.name) \(.arguments|tostring)" else empty end'
```

1. **Memory that outlasts the process.**

   ```text
   Remember: I prefer answers under 3 sentences, and my LAN Firecracker host is nucbox.
   ```

   Quit, start again, and ask `What do you know about me and my setup?`. The agent saved it with `memory_profile`, so
   the answer comes from memory, not only from the conversation. Then try `Forget that my host is nucbox.`, restart,
   and ask again.

2. **A reminder.**

   ```text
   In 2 minutes remind me to check the Firecracker logs.
   ```

   The agent calls `schedule` with `in: "2m"`; the server works out the time, since the model has no clock. Two minutes
   later the routine runs, the agent calls `send_to_user`, and chat prints `agent (message)> Reminder: ...`. The
   routine is lesson 4's sleeping task. Quit right after scheduling, wait three minutes and start again: an overdue
   reminder fires as soon as chat opens the storage. Then a repeating one: `Every weekday at 8 brief me on the
   weather.`, `What routines do I have?` (the list starts with the current time), and `Delete the briefing.`

3. **Kill it mid-thought.**

   ```text
   Explain step by step how a microVM boots, in detail.
   ```

   While it answers, run `pkill -9 -f "cli.ts chat"` in another terminal, then start chat again: it prints
   `agent (resumed cli:...)>` with the answer to the line it was killed on. If that terminal no longer shows what you
   type, run `stty sane`.

4. **Delegate to a helper.**

   ```text
   Use a helper to write a haiku about SQLite while you write one about KVM, then compare them.
   ```

   The agent calls `helper`; the helper's reports print indented as `  helper <name>> ...`, and its work is a task of
   its own in the `tasks` table (lesson 15).

5. **Teach it a skill.**

   ```text
   Save a skill called "commit-message": short imperative subject, no AI attribution, body explains why.
   ```

   Later, ask `Write a commit message for adding a gbot alias to the tutorial.` and see in the tool calls whether it
   loaded the skill before writing.

6. **Rate it, then correct it.** After an answer, `/good concise` or `/bad too long` (see Rate an answer). Then answer
   one with `no, that's wrong, ...`: the correction is recorded as implicit feedback, score 0, in `gbot.feedback`.

7. **Notes.**

   ```text
   Keep a note called "gbot-todo" with: systemd unit for gbot serve, test the jailer.
   ```

   Then `Add "write lesson 6" to my gbot-todo note.` and `What's on my todo?`. A note is a document the agent edits
   with `note_*` tools; unlike the conversation, it stays whole when the conversation is compacted (lesson 13).

8. **Compaction.** After a long session, `/compact keep only the Firecracker details`, then ask about something from
   early on. The summary replaces the older turns from the next turn; the full history stays in storage (lesson 14).

Also: run `gbot chat src/agent.ts --faux` twice on the same storage and look at the entries: the second session
continues the first's conversation.

## Lesson 6: `http-api`, a long-running server with `gbot serve`

Lessons 1 to 5 ran an agent while a program or a terminal was open. An always-on agent needs a process that stays up
with the storage open, so routines fire on time (lesson 4) and clients can reach it whenever they want. That process
is `gbot serve`. It reads a config file, hosts the agent, and serves an HTTP and WebSocket API. Every channel in the
lessons that follow goes through this API's router: email, Telegram, and the routines themselves.

### The three files

```text
examples/http-api/
├── gbot.config.ts   the server's config: which agent, and where and how it runs
├── src/agent.ts     the agent: its name, model and instructions
└── src/main.ts      a demo program: runs the same server in-process and talks to it as a client
```

They are used two separate ways:

| You run | It reads | Runs `main.ts`? |
| --- | --- | --- |
| `gbot serve` | `gbot.config.ts`, which imports `src/agent.ts` | No |
| `node src/main.ts` | `gbot.config.ts` too, through `loadConfig()`, which imports `src/agent.ts` | It is `main.ts` |

`agent.ts` never runs by itself. It's a module that something imports: the config file here, or `gbot chat` directly
in lesson 5. `main.ts` is not part of the server. It shows what `gbot serve` does inside, and what a client does
outside, in one program for a test to run. `gbot serve` never runs it.

### The code: `src/agent.ts`

```ts
export default defineAgent({
	name: "assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are a concise assistant running inside gbot. Answer in one or two sentences. When several messages arrive " +
		"together, answer them together.",
});
```

The same kind of module as lesson 5's, with a default export made with `defineAgent()`:

- `name` names the storage file: `.data/assistant.sqlite`.
- `model` is the agent's own choice. The config can replace it, and `--faux` replaces both.
- `instructions` become the system prompt. The last sentence is there for the router: messages that arrive together
  reach the agent as one input (see Run it), and the agent should answer them as one.

### The code: `gbot.config.ts`

```ts
// The config `gbot serve` reads from this directory. Paths are relative to this file.
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	// Claude Haiku 5.5 unless GBOT_MODEL names another, such as claude-sonnet-5-5.
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	computer: "local",
	// Keep the token out of this file: GBOT_TOKEN, or a new one printed at each start.
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	router: { batchMs: 800, maxBatch: 4 },
});
```

A config is TypeScript, not JSON or YAML. It's a module like any other, so it imports the agent, reads environment
variables, and can compute values. `defineConfig()` only gives it types; the value is a plain object:

- `agent`: the agent this server hosts, imported from `src/agent.ts`. Importing it is what runs `agent.ts`.
- `model`: replaces the agent's model. `GBOT_MODEL` picks another without editing a file.
- `storage`: the directory for `<agent name>.sqlite`, relative to the config file (not to where you run `gbot`).
  `--data <dir>` replaces it.
- `computer`: `"local"` gives the agent a directory on this machine, `.data/computer/`. A later lesson uses a
  Firecracker microVM instead.
- `http`: where the API listens, and its bearer token. Both come from the environment, so the secret never sits in a
  file you commit.
- `router`: how long to wait for more messages before submitting a batch (`batchMs`), and the most per batch
  (`maxBatch`).

The manual's [config table](PROGRAMMERS_MANUAL.md#the-config-file) lists every field. Most of them are later lessons.

### What `gbot serve` does

`gbot` is the alias from [How to follow along](#how-to-follow-along), so `gbot serve` is
`node ~/Development/gbot/packages/server/src/cli.ts serve`. Node runs `cli.ts` directly; there is no build step. Its
`serve` command, shortened here, is all there is to it ([`packages/server/src/cli.ts`](../packages/server/src/cli.ts)):

```ts
async function serve(values: Values): Promise<number> {
	let config = await loadConfig(values.config ?? CONFIG_FILE); // CONFIG_FILE = "gbot.config.ts"
	if (values.data !== undefined) config = { ...config, storage: resolve(values.data) };
	const chosen = await models(config, values); // --faux: the echo model; else Anthropic, with ANTHROPIC_API_KEY
	const gbot = await startGbot(chosen.config, { models: chosen.models, onLog, onReport });
	console.log(`gbot: ${names} serving on ${gbot.api.url}, storage ${chosen.config.storage}`);
	console.error("gbot: Ctrl-C to stop.");
	await new Promise<void>((done) => {
		process.once("SIGINT", done);
		process.once("SIGTERM", done);
	});
	await gbot.close();
	return 0;
}
```

In order:

1. **Find the config.** `gbot.config.ts` in the current directory is the expected name; `--config <file>` names
   another. That's why you run `gbot serve` in `examples/http-api`. Anywhere else:

   ```text
   gbot: no config file at /home/marco/Development/gbot/examples/gbot.config.ts
   ```

2. **Load it.** `loadConfig()` imports the file as a module, so its imports run, `src/agent.ts` among them. It takes
   the default export and resolves relative paths (`storage: ".data"`) against the file's directory.
3. **Pick the models.** With `--faux`, the offline echo model replaces the config's model. Otherwise the Anthropic
   provider, which needs `ANTHROPIC_API_KEY`.
4. **Start the server.** `startGbot()` opens the agent's storage (`.data/assistant.sqlite`), finishes what a previous
   process left unfinished (lesson 3), reads back the router's message log, and starts the HTTP and WebSocket API.
5. **Wait.** Until Ctrl-C (SIGINT) or SIGTERM, the process serves requests, fires routines and runs the agent.
6. **Stop.** `gbot.close()` submits what the router still holds, waits until it is stored, stops the API, and closes
   the storage.

`gbot serve` is that and nothing more. The server is `startGbot()`, which `main.ts` calls too.

### Run it

Start the server in the `examples/http-api` directory, with a token of your own so it stays the same across restarts.
The config listens on `GBOT_LISTEN`, default `127.0.0.1:8080`. This lesson uses 8787, since 8080 is often taken
(`gbot: listen EADDRINUSE` says so):

```bash
export GBOT_TOKEN=tutorial-token-0123456789
export GBOT_LISTEN=127.0.0.1:8787
gbot serve --faux     # offline echo model; without --faux, Claude Haiku (needs ANTHROPIC_API_KEY)
```

```text
gbot: assistant serving on http://127.0.0.1:8787, storage /home/marco/Development/gbot/examples/http-api/.data
gbot: Ctrl-C to stop.
```

Without `GBOT_TOKEN` it makes up a token and prints it (`gbot: token l2ElXyHVPCq2MlRwdTJVug (set GBOT_TOKEN to keep
one)`); a token you set is never printed. The server runs until Ctrl-C or SIGTERM. Then it submits what the router
still holds and closes the storage.

In a second terminal, set up a few shell variables. Everything below is plain `curl`:

```bash
export GBOT_TOKEN=tutorial-token-0123456789
B=http://127.0.0.1:8787; A="Authorization: Bearer $GBOT_TOKEN"; J='content-type: application/json'
```

**Health, and the token.** `/v1/health` is the only route without a token:

```bash
curl -s $B/v1/health
curl -s -w ' %{http_code}\n' $B/v1/transcript
```

```text
{"ok":true,"agent":"assistant","agents":["assistant"]}
{"error":"missing or wrong bearer token"} 401
```

**Ask and wait.** With `wait: true` the request returns once the agent has answered:

```bash
curl -s -w '\n' $B/v1/messages -H "$A" -H "$J" -d '{"id":"q-1","text":"What is a durable workflow?","wait":true}'
```

```text
{"id":"http:q-1","status":"done","text":"echo: What is a durable workflow?"}
```

The message's ID is `<channel>:<your id>`, here `http:q-1`. It becomes the input's request ID in storage, as
`hello:<question>` did in lesson 1.

**Retry it.** A client that never saw the answer, say because the network dropped, sends the same message again:

```bash
curl -s -w ' %{http_code}\n' $B/v1/messages -H "$A" -H "$J" -d '{"id":"q-1","text":"What is a durable workflow?"}'
```

```text
{"id":"http:q-1","status":"done","text":"echo: What is a durable workflow?"} 202
```

The router knows `http:q-1`, so it hands back the stored answer and the agent is not asked twice.

The ID is the message. Reuse it for a new question and the server refuses it, since that's a client bug, not a retry:

```bash
curl -s -w ' %{http_code}\n' $B/v1/messages -H "$A" -H "$J" -d '{"id":"q-1","text":"What is in my todo?","wait":true}'
```

```text
{"id":"http:q-1","error":"message http:q-1 was sent before with different text; a new message needs a new ID"} 409
```

A new question needs a new ID. (`-w '\n'` only adds the newline the JSON lacks.)

**Don't wait.** Without `wait`, the server answers `202` at once. Poll the message, or wait on it later:

```bash
curl -s -w ' %{http_code}\n' $B/v1/messages -H "$A" -H "$J" -d '{"id":"q-2","text":"And a durable task?"}'
curl -s $B/v1/messages/http:q-2 -H "$A"; echo
curl -s "$B/v1/messages/http:q-2?wait=true" -H "$A"; echo
```

```text
{"id":"http:q-2","status":"waiting"} 202
{"id":"http:q-2","status":"waiting"}
{"id":"http:q-2","status":"done","text":"echo: And a durable task?"}
```

`waiting` means the router is holding the message to see whether more arrive; `submitted` means its batch went to the
agent. Either way the `202` came only once the message was written to storage, so from then on a crash doesn't lose
it (see Restart it).

**Three quick messages, one input.** People send "Name a planet." and then two afterthoughts. Messages that arrive
within `batchMs` (800 ms) of each other become one input, up to `maxBatch` (4):

```bash
for m in "1:Name a planet." "2:And a moon of it." "3:One word each."; do
  curl -s -w '\n' $B/v1/messages -H "$A" -H "$J" -d "{\"id\":\"b-${m%%:*}\",\"text\":\"${m#*:}\"}"
done
for i in 1 2 3; do curl -s "$B/v1/messages/http:b-$i?wait=true" -H "$A"; echo; done
```

```text
{"id":"http:b-1","status":"waiting"}
{"id":"http:b-2","status":"waiting"}
{"id":"http:b-3","status":"waiting"}
{"id":"http:b-1","status":"done","text":"echo: Name a planet.\n\nAnd a moon of it.\n\nOne word each."}
{"id":"http:b-2","status":"done","text":"echo: Name a planet.\n\nAnd a moon of it.\n\nOne word each."}
{"id":"http:b-3","status":"done","text":"echo: Name a planet.\n\nAnd a moon of it.\n\nOne word each."}
```

One model call, one answer, shared by all three messages. Their texts are joined by blank lines, and the agent's
instructions say "When several messages arrive together, answer them together."

**The transcript** is the conversation as a client sees it, read from storage:

```bash
curl -s $B/v1/transcript -H "$A" | jq -c '.items[] | [.entryId, .role, .text]'
```

```text
[7,"user","What is a durable workflow?"]
[11,"assistant","echo: What is a durable workflow?"]
[12,"user","And a durable task?"]
[15,"assistant","echo: And a durable task?"]
[17,"user","Name a planet.\n\nAnd a moon of it.\n\nOne word each."]
[20,"assistant","echo: Name a planet.\n\nAnd a moon of it.\n\nOne word each."]
```

Five messages, three inputs: the retry is not there, and the three quick ones are one.

**Events over the WebSocket.** A client that wants answers pushed, like a chat UI, keeps `/v1/events` open. Browsers
can't set headers on a WebSocket, so it takes the token as `?token=`. Node 22 has `WebSocket` built in, so a
one-liner can watch it:

```bash
node -e 'const ws = new WebSocket(`ws://127.0.0.1:8787/v1/events?token=${process.env.GBOT_TOKEN}`); ws.onmessage = (e) => console.log(e.data);'
```

Post a message from a third terminal (or Ctrl-Z, `bg`, then curl) and watch it go through:

```text
{"type":"ready","agent":"assistant"}
{"type":"accepted","id":"http:ws-demo"}
{"type":"answer","ids":["http:ws-demo"],"status":"done","text":"echo: Hello over HTTP, heard on the socket.","answerId":32}
```

A message the agent sends with `send_to_user`, such as a reminder (lesson 5), arrives here as
`{"type":"message","text":...}`. A WebSocket client can also send messages itself, as
`{"type":"message","id":"...","text":"..."}`.

### Check it in one go

[`smoke.sh`](../examples/http-api/smoke.sh) walks through the steps above against a running server. For each one it
says what is tested and why, shows the exact `curl` command (copy it to run it yourself), the server's response, and
`PASS` or `FAIL`. It makes up new message IDs each run, so it can run again and again on the same storage, after a
restart too:

```bash
./smoke.sh                           # the server on GBOT_LISTEN, with GBOT_TOKEN
./smoke.sh http://127.0.0.1:8787     # or name it
./smoke.sh --quiet                   # only the PASS and FAIL lines
```

One step of its output:

```text
== 5. Reused ID
   The same id with another text is not a retry but a client bug: the old answer would be the wrong one.
$ curl -s -X POST 'http://127.0.0.1:8787/v1/messages' -H "Authorization: Bearer $GBOT_TOKEN" -H 'content-type: application/json' -d '{"id":"s-1794111384-1","text":"something else"}'
   -> 409 {"id":"http:s-1794111384-1","error":"message http:s-1794111384-1 was sent before with different text; a new message needs a new ID"}
PASS a reused ID with other text is refused
   Refused, so the mistake shows. A new message needs a new id.
```

The eight steps: health, the token, ask and wait, retry, reused ID, don't wait, batching, and an unknown message. It
exits non-zero if any check fails, so `--quiet` also works as a check after a deploy.

### The same, from a program: `src/main.ts`

`main.ts` is a test of the whole example, so it does both sides in one process. First the server, as `gbot serve`
does:

```ts
const live = Boolean(process.env.ANTHROPIC_API_KEY);
const config = await loadConfig(join(import.meta.dirname, "..", "gbot.config.ts"));
const echo = echoModels();
const storage = await mkdtemp(join(tmpdir(), "gbot-http-api-"));
const gbot = await startGbot(
	{
		...config,
		...(live ? {} : { model: echo.model }),
		storage, // a fresh directory, so each run starts a new conversation
		http: { listen: "127.0.0.1:0" }, // any free port, and a new random token
	},
	live ? {} : { models: echo.models },
);
const { url, token } = gbot.api;
```

- **The same config file**, read with the same `loadConfig()`. The path is built from `import.meta.dirname` (the
  directory of `main.ts`), so it works from any directory.
- **Three changes before starting:**
  - without `ANTHROPIC_API_KEY`, the echo model, as `--faux` would do;
  - a temporary storage directory instead of `.data`, deleted at the end, so each run starts fresh and the same IDs
    can be used every time;
  - port `0`, so the system picks a free port, and no token, so the server makes one up. Two runs never collide, and
    `gbot.api` says where the server listens and with what token.
- **`startGbot()` returns once the server is listening.** `gbot.api.url` and `gbot.api.token` are all a client needs.

Then the client, with plain `fetch` and Node's built-in `WebSocket`:

```ts
async function api(path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
	const response = await fetch(`${url}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
}

try {
	// 1. Post a message and wait for its answer.
	const asked = await api("/v1/messages", { id: "q-1", text: "What is a durable workflow?", wait: true });
	// 2. The client retries with the same ID: the router knows it, and nothing is asked twice.
	const retried = await api("/v1/messages", { id: "q-1", text: "What is a durable workflow?" });
	// 3. Three quick messages over the WebSocket become one input; the answer comes back as an event.
	const socket = new WebSocket(`${url.replace("http", "ws")}/v1/events?token=${token}`);
	...
	for (const [id, text] of [["w-1", "Name a planet."], ["w-2", "And a moon of it."], ["w-3", "One word each."]]) {
		socket.send(JSON.stringify({ type: "message", id, text }));
	}
	// 4. The transcript has each input and answer once.
	const { body } = await api("/v1/transcript");
} finally {
	await gbot.close();
	await rm(storage, { recursive: true, force: true });
}
```

These are the steps you ran with `curl`: ask and wait, retry, three quick messages (over the WebSocket this time, so
their IDs are `ws:...`), and the transcript. The `finally` stops the server and deletes its storage even if a step
fails. Run it, in the `examples/http-api` directory or anywhere:

```bash
node src/main.ts
```

```text
serving assistant on http://127.0.0.1:45603
POST /v1/messages -> 200 {"id":"http:q-1","status":"done","text":"echo: What is a durable workflow?"}
retry -> 202 {"id":"http:q-1","status":"done","text":"echo: What is a durable workflow?"}
ws answer for ws:w-1, ws:w-2, ws:w-3: "echo: Name a planet.\n\nAnd a moon of it.\n\nOne word each."
transcript: user, assistant, user, assistant
```

It doesn't touch `.data` or port 8787, so it can run while your `gbot serve` is up. `test/examples.test.ts` runs it
on every `pnpm check`. Embedding the server in your own program, or in a test, is the same: `loadConfig()` or a config
object, then `startGbot()`.

### Look at the storage

The server keeps the agent in `.data/assistant.sqlite`, the same tables as lesson 1. Stop the server first or open it
read-only, as here. Each input is a submission, with the message's ID as its request ID:

```bash
sqlite3 -readonly .data/assistant.sqlite "select record from submissions order by id" | jq -c '{id, requestId}'
```

```text
{"id":8,"requestId":"http:q-1"}
{"id":13,"requestId":"http:q-2"}
{"id":18,"requestId":"batch:http:b-1,http:b-2,http:b-3"}
```

A batch is stored under the IDs of all its messages. Each message also goes into the router's message log, the
`gbot.messages` document, the moment it arrives. Its revisions show a message's life:

```bash
sqlite3 -readonly .data/assistant.sqlite "select r.seq, r.content from document_revisions r join documents d on d.id = r.document_id where d.kind = '\"gbot.messages\"' order by r.seq" | tail -3
```

```text
12|[["s",["conversations","1","http:b-3"],{"hash":"a0cd6c742e1b56b0","priority":"owner","text":"One word each."}]]
13|[["s",["conversations","1","http:b-1","request"],"batch:http:b-1,http:b-2,http:b-3"],...]
16|[["d",["conversations","1","http:b-1","text"]],["d",["conversations","1","http:b-2","text"]],...]
```

Logged with its text and a hash of it (12); given its batch's request ID before the batch is submitted (13); and its
text dropped once pi-durable has the input (16). The hash stays, to tell a retry from a reused ID.

### Restart it

Stop the server with Ctrl-C and start it again. On start the router reads its message log back, so it knows the
last 1000 messages again.

**A retry after a restart is still dropped**, and a reused ID still refused:

```bash
curl -s -w '\n' $B/v1/messages -H "$A" -H "$J" -d '{"id":"q-1","text":"What is a durable workflow?","wait":true}'
curl -s -w ' %{http_code}\n' $B/v1/messages -H "$A" -H "$J" -d '{"id":"q-1","text":"What is in my todo?"}'
curl -s $B/v1/transcript -H "$A" | jq '.items | length'
```

The old answer comes back, then the `409`, and the transcript has as many items as before the restart.

**So is a message retried alone from a batch.** `b-2` went out in the batch `batch:http:b-1,http:b-2,http:b-3`, but the
log knows which batch:

```bash
curl -s -w '\n' $B/v1/messages -H "$A" -H "$J" -d '{"id":"b-2","text":"And a moon of it.","wait":true}'
```

```text
{"id":"http:b-2","status":"done","text":"echo: Name a planet.\n\nAnd a moon of it.\n\nOne word each."}
```

**`202` is never lost, even with `kill -9`.** Kill the server inside the 800 ms in which the router holds a message:

```bash
curl -s -w ' %{http_code}\n' $B/v1/messages -H "$A" -H "$J" -d '{"id":"lost-1","text":"Do not lose me."}' && pkill -9 -f "cli.ts serve"
```

```text
{"id":"http:lost-1","status":"waiting"} 202
```

The process died before the batch was submitted, but the message was in the log before the `202`. Start the server
again: it submits what the log says was held, and the message is answered without anyone retrying:

```bash
curl -s -w '\n' "$B/v1/messages/http:lost-1?wait=true" -H "$A"
```

```text
{"id":"http:lost-1","status":"done","text":"echo: Do not lose me."}
```

The last revisions of the message log show it: logged by the killed process, then given its request ID and stored by
the new one. Had the kill come between those two, after the request ID was logged but before pi-durable stored the
input, the new process would submit it again under that same request ID, and pi-durable would drop it if it had
arrived. Each step is written down before the next is taken, so a restart can pick up at any of them: lesson 3's idea,
applied to the router.

### Rules

- **A message is `<channel>:<id>`.** Give each message an ID, and send the same ID, with the same text, on a retry.
  Without one, the server makes up a random ID and a retry is a new message. Retry until you get a `202` or an
  answer: from then on the message survives a crash.
- **One process per storage.** While `gbot serve` runs, don't open `.data/assistant.sqlite` with `gbot chat` or a
  lesson's program (lesson 4); read it with `sqlite3 -readonly`.
- **Bind to localhost.** `127.0.0.1` is the default address. The token is the owner's, so anyone holding it is you.
  Reaching the server from elsewhere is a later lesson (the Cloudflare Tunnel).

### Try it

- Run `gbot serve` without `--faux` and ask a real question. Then send three related questions within a second and see
  whether Claude answers them together.
- Keep the WebSocket one-liner open, then tell the agent over curl to remind you in 1 minute. The reminder arrives as a
  `message` event, from a routine, with no client request behind it.
- Ask it about something you told the lesson 5 agent, such as your todo note. It doesn't know: this is a different
  agent (`assistant`), and each agent has its own storage, so its own memory.
- With the server stopped, run `gbot chat --config gbot.config.ts --faux` in the same directory. Chat opens the same
  storage, so the curl conversation is there to continue.
