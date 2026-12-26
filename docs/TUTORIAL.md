# gbot tutorial

A guided tour of gbot, one example at a time. Each lesson runs an example, walks through its code, and opens the
storage to show what the agent actually recorded. The [Programmer's Manual](PROGRAMMERS_MANUAL.md) is the reference;
this is the path through it.

When you have done these lessons, go on with the [advanced tutorial](ADVANCED_TUTORIAL.html): twelve interactive lessons
on the advanced examples (approval gates, auto-review and secrets, memory, compaction, helpers, MCP, a real agent on a
Firecracker microVM, eval suites, chaos tests and training data), each with code walkthroughs, the real output,
interactive models of the mechanism, quizzes and exercises. It is one self-contained HTML file; open it in a browser.
On your dev machine, from the top of the checkout, on Linux:

```bash
xdg-open docs/ADVANCED_TUTORIAL.html
```

or on macOS:

```bash
open docs/ADVANCED_TUTORIAL.html
```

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

gbot is a thin layer. Most of the machinery is the **pi** family of packages from Earendil, pinned to 1.7.0 (read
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
  second process from opening the file here, because this program opens it with pi-durable directly. gbot's own
  commands lock the storage (lesson 8), so a second `gbot serve` or `gbot chat` is refused.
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
{"sections":["instructions","memory"],"tools":["send_to_user","schedule","helper","memory_profile","memory_log","scratchpad_set","note_save","note_delete","memory_search","note_read","skill_load","skill_copy","skill_save","output_read"]}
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
  is stopped, chat can open its storage; while it runs, chat refuses, since one process owns a storage (lessons 4
  and 8).
- **Approvals:** when a tool needs approval, chat prints `approval> ...` and you answer `approve <code>` or `deny
  <code>`, or just `y` or `n` for the oldest request waiting (lesson 11).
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

### The files

```text
examples/http-api/
├── gbot.config.ts   the server's config: which agent, and where and how it runs
├── src/agent.ts     the agent: its name, model and instructions
└── smoke.sh         a guided check of a running server (Check it in one go)
```

There is no program of yours to run. `gbot serve` reads `gbot.config.ts`, and the config imports `src/agent.ts`.
`agent.ts` never runs by itself: like lesson 5's, it's a module that something imports, here the config file.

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

`gbot serve` is that and nothing more: the server is `startGbot()`. Later lessons call `startGbot()` from their own
programs, to run the server and play its clients in one process.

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

**How to retry, then.** Send exactly the same request again, the same `id` and the same `text`. The client picks the
ID once, when the message is created, and keeps it with the text until it has an answer:

```bash
ID=$(uuidgen)                                  # once per message, never per attempt
MSG='{"id":"'$ID'","text":"What is a durable workflow?","wait":true}'

curl -s -w '\n' $B/v1/messages -H "$A" -H "$J" -d "$MSG"    # times out, connection drops...
curl -s -w '\n' $B/v1/messages -H "$A" -H "$J" -d "$MSG"    # ...so send exactly the same thing again
```

Whatever happened to the first attempt, the retry is safe:

| First attempt | What the retry gets |
| --- | --- |
| Never reached the server | The message is taken in now and answered: this is the first real attempt |
| Reached it, still being answered | The same message, still in progress. With `wait`, the answer once it's ready |
| Answered, but the response was lost | The stored answer at once, and the agent isn't asked again |
| Reached it, then the server was killed | After the restart, the stored answer, or the message is answered now. Either way, only once |

Two tips. After a `202` the message is stored, so you can wait for it with `GET /v1/messages/http:<id>?wait=true`
instead of posting again; both work. And never make the ID from the attempt, such as the time of the send or a count of
tries: then every retry is a new message, answered again. Make it from the message, or generate it once and store it.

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

**Attach in the terminal.** `gbot attach` is a ready-made client of this socket, the terminal counterpart of
`gbot chat` for a server that is running. It opens `/v1/events?live=1`, which also streams what the agent is doing:
the answer as it is written, each tool call while it runs and its result. In a third terminal, in the same directory:

```bash
gbot attach        # reads http.listen from gbot.config.ts; the token from GBOT_TOKEN
```

Type a message and press Enter. Esc interrupts a running turn, a key answers the oldest approval request (`y` approves, `n` denies), and
Ctrl+D leaves; the server and the agent keep running. Tool calls are hidden unless you start it with
`gbot attach --activity` or type `/activity`. With the echo model there is not much to watch; the
[attach-agent](../examples/attach-agent/src/main.ts) example has a slow tool, so you can see calls as they run.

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
  storage, so the curl conversation is there to continue. With the server running, `gbot attach` shows the same
  conversation without stopping it.

## Lesson 7: `routines`, prompts on a schedule

A routine is a prompt the agent is given on a schedule: every weekday at 8, or once at 10:30. It is lesson 4's sleeping
task made general: a `gbot.routine` task that sleeps in storage until its next run, so no process holds it while it
waits, and it survives restarts. When it is due, the server gives the agent its prompt, as a message from the routine.

Routines come from three places, all the same underneath:

- **The config**: a `routines` list in `gbot.config.ts`, kept in step at each start.
- **The agent**: its `schedule` tool, so "remind me at 10:30" works (lesson 5's chat, item 2).
- **The API**: `GET`, `POST` and `DELETE /v1/routines`, for you or a client.

The lesson has two parts: routines on lesson 6's server, in real time, and then the example, which runs two days of
routines in five seconds on a clock it moves itself.

### Part 1: routines on your server

Keep lesson 6's server running (`gbot serve --faux` in `examples/http-api`, on port 8787), and in the second terminal
the same `B`, `A` and `J` variables.

**Create a one-time routine**, a minute from now. `at` is an ISO 8601 time with its offset; `date -u` makes one:

```bash
AT=$(date -u -d '+1 min' +%FT%TZ)
curl -s -w ' %{http_code}\n' $B/v1/routines -H "$A" -H "$J" \
  -d "{\"name\":\"stretch\",\"at\":\"$AT\",\"prompt\":\"Remind the user to stand up and stretch.\"}"
```

```text
{"name":"stretch","prompt":"Remind the user to stand up and stretch.","timezone":"UTC","catchUp":"latest","source":"agent","at":1794113300000,"id":7,"next":"2026-11-08T04:48:20.000Z"} 201
```

`source: "agent"`: a routine made over the API belongs to the agent, as if it had scheduled it itself. `id` is its
task's ID in storage. `at` comes back as milliseconds since 1970; `next` is the same time, readable.

**And a repeating one**, every minute, with a 5-field cron expression (minute, hour, day of month, month, day of
week):

```bash
curl -s -w ' %{http_code}\n' $B/v1/routines -H "$A" -H "$J" -d '{"name":"tick","cron":"* * * * *","prompt":"Say the time."}'
curl -s -w ' %{http_code}\n' $B/v1/routines -H "$A" -H "$J" -d '{"name":"Bad Name","cron":"* * * * *","prompt":"x"}'
```

```text
{"name":"tick","prompt":"Say the time.","timezone":"America/Los_Angeles","catchUp":"latest","source":"agent","cron":"* * * * *","id":8,"next":"2026-11-08T04:49:00.000Z"} 201
{"error":"routine name \"Bad Name\": use lowercase letters, digits and dashes, starting with a letter"} 400
```

A cron runs in a time zone, the server's unless you give `timezone` (an IANA name such as `Europe/Rome`): "0 8 * * *"
means 8 o'clock somewhere. An `at` carries its own offset, so its zone only words the time in messages, UTC by default.

**In storage, each is a sleeping task.** Its state holds the time it wakes, `until`, and nothing runs until then:

```bash
sqlite3 -readonly .data/assistant.sqlite "select record from tasks where kind = '\"gbot.routine\"'" | jq -c '{id, input: .input.name, state}'
```

```text
{"id":7,"input":"stretch","state":{"status":"sleeping","checkpoint":{"phase":"fire","due":1794113300000},"until":1794113300000}}
{"id":8,"input":"tick","state":{"status":"sleeping","checkpoint":{"phase":"fire","due":1794113340000},"until":1794113340000}}
```

This is lesson 4's `sleepUntil`, with the next run as its checkpoint.

**Watch one fire.** After the minute, `stretch` is gone from `GET /v1/routines` (a one-time routine ends after its
run), its task is `terminal`, and the transcript has the run:

```bash
curl -s $B/v1/routines -H "$A" | jq -c '.routines[] | {name, next}'
curl -s $B/v1/transcript -H "$A" | jq -c '.items[-2:][] | [.role, .text]'
```

```text
{"name":"tick","next":"2026-11-08T04:49:00.000Z"}
["user","Routine \"stretch\" (scheduled for 2026-11-08 04:48 UTC). Nobody is waiting for your answer: if the user should hear about this, use send_to_user.\n\nRemind the user to stand up and stretch."]
["assistant","echo: Routine \"stretch\" (scheduled for 2026-11-08 04:48 UTC). Nobody is waiting for your answer: if the user should hear about this, use send_to_user.\n\nRemind the user to stand up and stretch."]
```

The run is an input like a message, with a header the server adds: which routine, the time it was for, and that
nobody is waiting. That last part matters. A routine's input is a *background* message (lesson 6's router): it queues
behind whatever the agent is doing, and its answer goes to no one. The echo model's answer above reached nobody. To
reach the user, the agent calls `send_to_user`. With Claude it does, and a client on the WebSocket (lesson 6's
one-liner) gets it as `{"type":"message","text":"..."}`; `gbot chat` prints it as `agent (message)>`.

**Each run has a request ID**, `routine:<task>:<time>`:

```bash
sqlite3 -readonly .data/assistant.sqlite "select record from submissions order by id" | jq -r '.requestId' | grep routine
```

```text
routine:7:1794113300000
```

A routine task submits its run, then sleeps until the next one. If the server dies in between, the restarted task
submits the same run again, under the same request ID, and pi-durable drops it: a run never happens twice.

**Miss some runs.** `tick` runs every minute. Stop the server with Ctrl-C, wait two and a half minutes, and start it
again. The transcript gets one run, not three:

```bash
curl -s $B/v1/transcript -H "$A" | jq -r '.items[] | select(.role == "user") | .text | split("\n")[0]' | tail -1
```

```text
Routine "tick" (scheduled for 2026-11-07 20:51 America/Los_Angeles; 2 earlier missed runs were skipped). Nobody is waiting for your answer: if the user should hear about this, use send_to_user.
```

On start the sleeping task woke overdue (lesson 4), and its `catchUp` setting decided what to do with the runs it
missed:

| `catchUp` | Does |
| --- | --- |
| `latest` (default) | Runs the most recent missed run once and skips the older ones. The prompt says how late it is and how many were skipped |
| `skip` | Runs none of them. A run less than a minute late still counts as on time |
| `all` | Runs each missed run, oldest first, at most 50 |

`latest` suits a briefing: after a weekend down you want one, saying it's late, not three. `all` suits work that has
to happen for each period, such as a daily report.

**Delete it**, or it says the time every minute from now on:

```bash
curl -s -w ' %{http_code}\n' -X DELETE $B/v1/routines/tick -H "$A"
```

```text
{"deleted":"tick"} 200
```

### Part 2: the example, on a clock it moves

Waiting minutes to see a routine fire is slow, and days impossible. [`examples/routines`](../examples/routines/src/main.ts)
runs a weekday briefing, a reminder the agent schedules, and two days of downtime in five seconds, because the server
runs on a clock the program moves. In the `examples/routines` directory:

```bash
node src/main.ts
```

```text
routines: briefing (config) next 2026-03-02T08:00:00.000Z
routines: briefing (config) next 2026-03-02T08:00:00.000Z, stretch (agent) next 2026-03-02T10:30:00.000Z
-- clock 2026-03-02T08:00:05Z
user hears: Morning briefing (scheduled for 2026-03-02 08:00 UTC).
-- clock 2026-03-02T10:30:05Z
user hears: Time to stand up and stretch.
server stopped
-- clock 2026-03-04T09:00:00Z
server started
user hears: Morning briefing (scheduled for 2026-03-04 08:00 UTC; running 60 min late because the server was down; 1 earlier missed run was skipped).
routines: briefing (config) next 2026-03-05T08:00:00.000Z
storage: /home/marco/Development/gbot/examples/routines/.data/assistant.sqlite
```

Monday 07:59: the config's briefing is due at 08:00, and the owner asks for a reminder at 10:30, which the agent
schedules. At 08:00 the briefing runs and at 10:30 the reminder; both reach the user through `send_to_user`. Then
the server is down from Monday noon to Wednesday 09:00: Tuesday's and Wednesday's briefings are missed, and on start
only Wednesday's runs, an hour late, saying so.

### The code

Unlike lesson 6, there is no `gbot.config.ts` and no `gbot serve`: the program builds the config as an object and
starts the server itself with `startGbot()`, which is what `gbot serve` calls. It has to, to hand the server its
clock. The program is in four parts.

**1. The model.** With `ANTHROPIC_API_KEY`, Claude. Without, a faux model scripted to do what Claude would, so the
example runs offline:

```ts
const respond = (context) => {
	const last = context.messages.at(-1);
	if (last?.role === "toolResult") return fauxAssistantMessage("Done.");
	const text = userText(context.messages);
	if (text.startsWith("Remind me")) {
		return fauxAssistantMessage(
			fauxToolCall("schedule", { action: "create", name: "stretch", at: "2026-03-02T10:30:00Z", prompt: "Remind the user to stand up and stretch." }),
			{ stopReason: "toolUse" },
		);
	}
	const routine = /^Routine "([^"]+)" \(([^)]*)\)/.exec(text);
	const message = routine?.[1] === "stretch" ? "Time to stand up and stretch." : `Morning briefing (${routine?.[2]}).`;
	return fauxAssistantMessage(fauxToolCall("send_to_user", { text: message }), { stopReason: "toolUse" });
};
```

A "Remind me" message gets a `schedule` call, a routine run gets a `send_to_user` call (with the run's header in it,
so you can see how late it was), and a tool result ends the turn. The tools are real: the scripted `schedule` call
creates a real routine.

**2. The agent and the config**:

```ts
const agent = defineAgent({
	name: "assistant",
	model: live ? { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" } : { provider: "faux", modelId: "faux-1" },
	instructions:
		"You are a personal assistant inside gbot. The user's time zone is UTC. For reminders, use the schedule tool " +
		"with `at`. When a routine runs, do what it asks and tell the user with send_to_user, in one short sentence.",
});

const config: GbotConfig = {
	agent,
	storage,
	http: { listen: "127.0.0.1:0" },
	routines: [
		{
			name: "briefing",
			cron: "0 8 * * 1-5", // 08:00 on weekdays
			timezone: "UTC",
			prompt: "Give the user a one-line morning briefing.",
			catchUp: "latest",
		},
	],
};
```

The instructions teach the agent the two things routines need from it: schedule with the tool, and answer a run with
`send_to_user`, since its plain answer reaches no one. The config is what `gbot.config.ts` would export, with one
routine. `storage` is `.data` next to the example, emptied at each start.

**3. The clock**:

```ts
let time = Date.parse("2026-03-02T07:59:00Z");
const clock = {
	now: () => time,
	setTimer: (callback: () => void, delayMs: number) => {
		const timer = setTimeout(callback, Math.min(delayMs, 20));
		return () => clearTimeout(timer);
	},
};
```

`startGbot(config, { models, ...clock })` gives the server, and pi-durable under it, this clock instead of the real
one. `now()` is the time the program sets. `setTimer` is how a sleeping task waits: instead of waiting the real
`delayMs`, which could be hours, it checks again in at most 20 ms whether `now()` has reached its time. So when the
program moves `time` past 08:00, the briefing wakes within 20 ms. Tests of routines and evals (a later lesson) use
the same trick.

**4. The story**:

```ts
let server = await serve(); // startGbot, and print every send_to_user as "user hears: ..."
const id = server.router.accept({ channel: "demo", text: "Remind me to stretch at 10:30 UTC today." });
await server.router.wait(id);

at("2026-03-02T08:00:05Z"); // the briefing is due
await heard(1);
at("2026-03-02T10:30:05Z"); // the reminder is due
await heard(2);

await server.close(); // down from Monday noon...
at("2026-03-04T09:00:00Z"); // ...to Wednesday 09:00
server = await serve();
await heard(3);
```

`router.accept()` is what the HTTP API calls for a POST; here the program is the client, on a channel it calls
`demo`. `serve()` subscribes to the router's events, as a WebSocket client would, and prints each `message` event:
that's how "user hears" lines appear. `heard(n)` waits until n messages have arrived. The restart is a real one:
`close()`, then `startGbot()` again on the same storage.

### Look at the storage

```bash
sqlite3 -readonly .data/assistant.sqlite "select id, kind, status from tasks where kind = '\"gbot.routine\"'"
sqlite3 -readonly .data/assistant.sqlite "select record from submissions order by id" | jq -r '.requestId'
```

```text
7|"gbot.routine"|sleeping
15|"gbot.routine"|terminal
demo:79ad21e3-109d-4767-8a36-c849f27ed13c
routine:7:1772438400000
routine:15:1772447400000
routine:7:1772611200000
```

Task 7 is the briefing, asleep until Thursday 08:00; task 15 the reminder, done after its one run. The submissions are
the owner's message (`demo:` and a random ID, since the program gave none) and the three runs, Monday's and
Wednesday's briefings under task 7 and the reminder under task 15. Tuesday's briefing has no submission: it was
skipped, not run. The runs in the conversation are `gbot.routine` entries:

```bash
sqlite3 -readonly .data/assistant.sqlite "select record from entries order by id" | jq -r 'select(.kind == "gbot.routine") | "\(.id)\t" + (.model[0].content | split("\n")[0])'
```

```text
19	Routine "briefing" (scheduled for 2026-03-02 08:00 UTC). Nobody is waiting for your answer: if the user should hear about this, use send_to_user.
29	Routine "stretch" (scheduled for 2026-03-02 10:30 UTC). Nobody is waiting for your answer: if the user should hear about this, use send_to_user.
37	Routine "briefing" (scheduled for 2026-03-04 08:00 UTC; running 60 min late because the server was down; 1 earlier missed run was skipped). Nobody is waiting for your answer: if the user should hear about this, use send_to_user.
```

### Rules

- **A routine needs a running server.** It sleeps in storage, but it fires only in a process that has the storage
  open. While nothing runs, its runs are missed, and `catchUp` decides what happens on start (lesson 4).
- **Config routines and the agent's are kept apart.** At each start the server makes the config's routines match the
  config: new ones are created, changed ones replaced, removed ones deleted. It never touches the agent's (from the
  `schedule` tool or the API), and the agent can't delete the config's.
- **Give a cron its time zone.** Without `timezone`, it's the server's, which may not be yours. The example sets
  `"UTC"`; genai's is `America/Los_Angeles`.
- **The model has no clock.** "In 2 minutes" works because `schedule` takes `in: "2m"`, counted on the server's
  clock. For "at 5pm", the agent can call `schedule` with `action: "list"` first: its answer starts with the current
  time.
- **Tell the user with `send_to_user`.** A run's answer reaches no one. The instructions say so, and so does the
  run's header.

### Try it

- With Claude (`gbot serve` without `--faux`, and the WebSocket one-liner from lesson 6 open), post
  `"In 2 minutes remind me to check the Firecracker logs."` and watch the reminder arrive as a `message` event. Then
  `GET /v1/routines` while it waits: the agent's routine is listed with `source: "agent"`.
- Post `"Every weekday at 8 brief me on the weather."`, then read the routine's `cron` and `timezone` from
  `GET /v1/routines`. Did the agent pick yours?
- In the example, change `catchUp` to `"all"` and run it. The first run after the start is Tuesday's, "running 1500
  min late"; the program stops at that third message, but the `gbot.routine` entries in storage show Wednesday's ran
  too. With `"skip"`, neither runs, and the program waits a minute for a message that never comes.
- Run the example with `ANTHROPIC_API_KEY` set: Claude writes the briefings, on the same fake clock.

## Lesson 8: `multi-agent`, several agents on one server

So far a server has hosted one agent. One server can host several: here a personal assistant and a researcher. Each
is a whole agent, with its own instructions, model, conversation, storage, routines and channels; they share the
process, the port, the token and, with email, one SendGrid domain. Two agents on one server cost one process, one
tunnel and one Inbound Parse URL instead of two of each, and neither sees the other's conversation.

The lesson has two parts: the two agents on your server with `gbot serve`, over HTTP, and then the example, which adds
email routed to each agent by its address, offline.

### The files

| File | What it is | Who runs it |
| --- | --- | --- |
| [`src/agents.ts`](../examples/multi-agent/src/agents.ts) | The two agents, as `defineAgent()` | Imported by the other two |
| [`gbot.config.ts`](../examples/multi-agent/gbot.config.ts) | The server: both agents, their models and channels | `gbot serve` (Part 1) |
| [`src/main.ts`](../examples/multi-agent/src/main.ts) | The example: the same agents with email, a fake SendGrid and the owner, in one program | `node src/main.ts` (Part 2) |

### The code: `src/agents.ts`

```ts
export const assistant = defineAgent({
	name: "assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		'You are a personal assistant. A message that starts with "Subject:" is an email: answer with the body of a ' +
		"reply, plain text, signed by nothing. Any other message is a chat message: answer briefly.",
});

export const researcher = defineAgent({
	name: "researcher",
	model: { provider: "anthropic", modelId: "claude-sonnet-5-5" },
	instructions:
		"You are a research assistant. Answer questions carefully, say how sure you are, and keep answers short enough " +
		"to read on a phone.",
});
```

Two agents, as in lesson 1, in one module with named exports. The `name` matters more now: it names the agent's
storage file, its routes and its WebSocket. The model in `defineAgent` is a default; the config can choose another.

### The code: `gbot.config.ts`

```ts
const owners = (process.env.GBOT_EMAIL_OWNERS ?? "you@example.com").split(",");
// Email only with a SendGrid key: without one, the agents still answer over HTTP.
const email = (from: string) => (process.env.SENDGRID_API_KEY ? { email: { from, owners } } : {});

export default defineConfig({
	storage: ".data",
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	agents: [
		{
			agent: assistant,
			model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
			...email(process.env.GBOT_EMAIL_FROM ?? "bot@agent.example.com"),
			...(process.env.TELEGRAM_BOT_TOKEN ? { telegram: { /* owners, webhookUrl */ } } : {}),
		},
		{
			agent: researcher,
			model: { provider: "anthropic", modelId: process.env.GBOT_RESEARCH_MODEL ?? "claude-haiku-5-5" },
			...email(process.env.GBOT_RESEARCH_FROM ?? "research@agent.example.com"),
			routines: [{ name: "digest", cron: "0 9 * * 1", prompt: "Send me, with send_to_user, three things worth reading this week in your field." }],
		},
	],
});
```

Compare lesson 6's config. Instead of `agent` at the top, there is a list, `agents`, and each entry takes the fields a
one-agent config has at its top level: `agent`, `model`, `router`, `routines`, `email`, `telegram` and the rest.
`storage` and `http` stay at the top: they belong to the server, not to an agent.

- **`model`** per agent overrides the agent's own: both run Haiku here unless `GBOT_MODEL` or `GBOT_RESEARCH_MODEL`
  name another, although `researcher` asks for Sonnet in `agents.ts`.
- **`email`** is added only when `SENDGRID_API_KEY` is set, by spreading `{ email: ... }` or `{}` into the entry. An
  email channel without a key stops the server at start (`gbot: email: set SENDGRID_API_KEY ...`), and the config is
  TypeScript, so it can decide. Telegram works the same way, and only the assistant has a bot.
- **`routines`**: the researcher has a weekly digest, Mondays at 9; the assistant has none.

### Part 1: two agents on your server

Lesson 6's server can keep running on 8787; this one listens on 8788. In the `examples/multi-agent` directory:

```bash
export GBOT_TOKEN=tutorial-token-0123456789
export GBOT_LISTEN=127.0.0.1:8788
gbot serve --faux
```

```text
gbot: assistant, researcher serving on http://127.0.0.1:8788, storage /home/marco/Development/gbot/examples/multi-agent/.data
gbot: Ctrl-C to stop.
```

`gbot serve` doesn't care how many agents the config has: it starts them all, each with its router, its routines and
its channels, behind one HTTP server. In a second terminal:

```bash
export GBOT_TOKEN=tutorial-token-0123456789
B=http://127.0.0.1:8788; A="Authorization: Bearer $GBOT_TOKEN"; J='content-type: application/json'
curl -s $B/v1/health
curl -s $B/v1/agents -H "$A"
```

```text
{"ok":true,"agents":["assistant","researcher"]}
{"agents":["assistant","researcher"]}
```

**Talk to each.** Lesson 6's routes are still there, under `/v1/agents/<name>/`:

```bash
curl -s -w ' %{http_code}\n' $B/v1/agents/assistant/messages -H "$A" -H "$J" -d '{"id":"q-1","text":"What is on today?","wait":true}'
curl -s -w ' %{http_code}\n' $B/v1/agents/researcher/messages -H "$A" -H "$J" -d '{"id":"q-1","text":"How old is the universe?","wait":true}'
```

```text
{"id":"http:q-1","status":"done","text":"echo: What is on today?"} 200
{"id":"http:q-1","status":"done","text":"echo: How old is the universe?"} 200
```

The same `id`, `q-1`, with two texts, and no 409: each agent has its own router and its own message log (lesson 6),
so an ID only has to be unique for one agent.

**Without the name**, the server can't know which agent you mean, and says what to use:

```bash
curl -s -w ' %{http_code}\n' $B/v1/messages -H "$A" -H "$J" -d '{"id":"q-2","text":"Hello?"}'
curl -s -w ' %{http_code}\n' $B/v1/agents/writer/messages -H "$A" -H "$J" -d '{"id":"q-2","text":"Hello?"}'
```

```text
{"error":"this server hosts assistant, researcher: use /v1/agents/<name>/messages"} 404
{"error":"no agent writer"} 404
```

With one agent, the routes answer at both `/v1/...` and `/v1/agents/<name>/...`, which is why lesson 6 could leave the
name out. A client written for one agent keeps working until you add a second; then it gets this 404.

**Each has its own conversation and routines**:

```bash
for a in assistant researcher; do curl -s $B/v1/agents/$a/transcript -H "$A" | jq -c '.items[] | [.role, .text]'; done
for a in assistant researcher; do curl -s $B/v1/agents/$a/routines -H "$A" | jq -c '[.routines[] | {name, cron, source, next}]'; done
```

```text
["user","What is on today?"]
["assistant","echo: What is on today?"]
["user","How old is the universe?"]
["assistant","echo: How old is the universe?"]
[]
[{"name":"digest","cron":"0 9 * * 1","source":"config","next":"2026-11-16T17:00:00.000Z"}]
```

The assistant never heard about the universe, and only the researcher has the digest (9 o'clock in the server's time
zone, 17:00 UTC; lesson 7).

**And its own WebSocket**, at `/v1/agents/<name>/events`. Lesson 6's one-liner, for the researcher:

```bash
node -e 'const ws = new WebSocket(`ws://127.0.0.1:8788/v1/agents/researcher/events?token=${process.env.GBOT_TOKEN}`); ws.onmessage = (e) => console.log(e.data);'
```

Then post one message to each agent from another terminal:

```bash
curl -s $B/v1/agents/assistant/messages -H "$A" -H "$J" -d '{"id":"q-3","text":"For the assistant.","wait":true}'
curl -s $B/v1/agents/researcher/messages -H "$A" -H "$J" -d '{"id":"q-3","text":"For the researcher.","wait":true}'
```

```text
{"type":"ready","agent":"researcher"}
{"type":"accepted","id":"http:q-3"}
{"type":"answer","ids":["http:q-3"],"status":"done","text":"echo: For the researcher.","answerId":18}
```

The socket hears only its agent. So does `send_to_user`: an agent's messages go to its own WebSocket clients and
channels, never another agent's.

**Look at the storage.** One SQLite file per agent, named after it, and a local computer each:

```bash
ls .data .data/computer
for a in assistant researcher; do echo "-- $a"; sqlite3 -readonly .data/$a.sqlite "select record from submissions order by id" | jq -r '.requestId'; done
```

```text
.data:
assistant.sqlite  assistant.sqlite-shm  assistant.sqlite-wal  computer  researcher.sqlite  researcher.sqlite-shm  researcher.sqlite-wal

.data/computer:
assistant  researcher
-- assistant
http:q-1
http:q-3
-- researcher
http:q-1
http:q-3
```

Each file is a whole pi-durable storage, as in lessons 1 to 7: everything you learned to read there works on either
file. Nothing in one refers to the other, so you can back up, move or delete one agent without touching the other.

**Chat with one of them.** Stop the server (Ctrl-C) first, then:

```bash
gbot chat --faux --agent researcher
```

```text
gbot: researcher ready, storage /home/marco/Development/gbot/examples/multi-agent/.data/researcher.sqlite. Type a message; Ctrl-D to quit.
```

`--agent` picks one from the config (default: the first). Stop the server first: one process owns a storage, and
while the server runs, chat refuses to open it:

```text
gbot: /home/marco/Development/gbot/examples/multi-agent/.data/researcher.sqlite is in use by process 3658121: one process owns a storage, so stop the other (gbot serve or gbot chat) first
```

Two writers on one storage is the one thing pi-durable does not survive (lesson 4), and it does no locking across
processes, so gbot does. While it has a storage open, a file next to it holds its process ID:

```bash
cat .data/researcher.sqlite.lock     # while the server runs
```

```text
3658121
```

A second `gbot serve` or `gbot chat` finds the file, sees that process is alive, and stops. Ctrl-C removes the file.
`kill -9` can't, so the file stays, but it names a process that is gone, and the next start takes it over.

### Part 2: the example, with email

Part 1 left out email, which needs a SendGrid account and a public URL. The example runs it offline: it plays
SendGrid and the owner in one program, with echo models. In the `examples/multi-agent` directory:

```bash
node src/main.ts
```

```text
agents: ["assistant","researcher"]
http assistant: "echo: Hello assistant"
http researcher: "echo: Hello researcher"
http unscoped 404: this server hosts assistant, researcher: use /v1/agents/<name>/messages
webhook 200: email to the researcher
email: dropped: no agent has the address nobody@agent.example.com
webhook 200: email to no agent
sendgrid: from research@agent.example.com, "Re: A question": "echo: Subject: A question\n\nWhat do you do?"
replies sent: 1
storage: /home/marco/Development/gbot/examples/multi-agent/.data
```

The first four lines are Part 1 again. Then two emails come in through the one Inbound Parse URL: one to the
researcher's address, which the researcher answers by email from that address, and one to an address no agent has,
which is dropped. Both webhooks get 200 (SendGrid would retry anything else, and retrying a dropped email changes
nothing).

### The code

The program is in four parts.

**1. A fake SendGrid.** An HTTP server that prints each mail it is asked to send and answers 202, as SendGrid's Mail
Send API does:

```ts
const sendgrid = createServer((request, response) => {
	// ... read the JSON body
	console.log(`sendgrid: from ${mail.from.email}, "${mail.subject}": ${JSON.stringify(mail.content[0]?.value)}`);
	sent++;
	response.writeHead(202).end();
});
```

**2. The server**, with the config as an object, as in lesson 7:

```ts
const mailbox = (from: string) => ({ from, owners: [owner], apiKey: "SG.fake", inboundSecret: secret });
const gbot = await startGbot(
	resolveConfig({
		storage,
		http: { listen: "127.0.0.1:0", token },
		agents: [
			{ agent: assistant, model, router: { batchMs: 0 }, email: mailbox("bot@agent.example.com") },
			{ agent: researcher, model, router: { batchMs: 0 }, email: mailbox("research@agent.example.com") },
		],
	}),
	{ models: echo.models, sendgrid: { apiBase: `http://127.0.0.1:${port}` }, onLog: (line) => console.log(line) },
);
```

The same two agents as `gbot.config.ts`, now each with an email channel. `apiKey` is fake and `sendgrid.apiBase` sends
the mail to the fake SendGrid instead of the real one. `inboundSecret` is the secret in the Inbound Parse URL,
`/v1/email/inbound/<secret>`; there is one URL for the whole server, so the agents must have the same secret, or the
server refuses to start. `listen` on port 0 takes any free port. `batchMs: 0` answers each message at once instead of
waiting 800 ms for more (lesson 6's batching). `onLog` prints the server's log lines, such as the dropped email.

**3. The owner over HTTP**: an `api()` helper that calls the routes of Part 1 with the token, as `curl` did.

**4. The owner's email.** SendGrid's Inbound Parse posts each email it receives to the URL as a form. `inbound()`
posts the same form:

```ts
const fields = {
	from: `Owner <${owner}>`,
	to,
	subject: "A question",
	text: "What do you do?",
	headers: `Message-ID: <${id}@example.com>\n`,
	envelope: JSON.stringify({ to: [to], from: owner }),
	dkim: "{@example.com : pass}",
};
const response = await fetch(`${gbot.api.url}/v1/email/inbound/${secret}`, { method: "POST", body: form });
```

The server routes each email by its recipient: the envelope's `to` (the address SendGrid delivered it to), else the
To and Cc headers. It goes to the agent whose `from` matches, as an owner message if the sender is in `owners` and
DKIM passed; mail to no agent is dropped and logged. The `Message-ID` becomes the message's ID, `email:<e1@example.com>`,
so a webhook SendGrid retries is a repeat, not a second message (lesson 6's retries).

The program sends the researcher one email, waits for the fake SendGrid to have one reply to send, and closes.

### Look at the storage

```bash
for a in assistant researcher; do echo "-- $a"; sqlite3 -readonly .data/$a.sqlite "select record from submissions order by id" | jq -r '.requestId'; done
sqlite3 -readonly .data/researcher.sqlite "select record from entries order by id" | jq -c 'select(.kind == "gbot.input") | {id, text: .model[0].content}'
```

```text
-- assistant
http:80b43666-00d6-4e05-b2c7-6d9caadb6a90
-- researcher
http:54796400-6859-455a-bb5a-3f6ad9e58c71
email:<e1@example.com>
{"id":8,"text":"Hello researcher"}
{"id":13,"text":"Subject: A question\n\nWhat do you do?"}
```

The HTTP messages have random IDs (the program gave none) and the email has its Message-ID. The researcher's
conversation holds both inputs, the email with its subject on top, which is how the agent knows to answer as a reply.
The assistant's storage has no trace of either email: the one to its address was never sent, and the one to nobody
went to no one.

### Rules

- **An agent's name is its address.** It names the storage file, the routes, the WebSocket and the Telegram webhook
  (`/v1/telegram/<name>/webhook`). Renaming an agent gives it a new, empty storage; the old file stays, unused.
- **Agents share the server, not their state.** Port, token and the Inbound Parse URL are shared. Conversations,
  routines, message IDs and storage are not, and `send_to_user` reaches only the agent's own clients and channels.
- **Different names, addresses and bots.** Two agents with the same name, email address or Telegram bot are
  refused at start: a message could not know where to go.
- **One secret for the Inbound Parse URL.** All agents' email channels must share `inboundSecret` (`GBOT_EMAIL_SECRET`).
- **With several agents, use the names in clients.** The unscoped routes answer 404 as soon as there is a second
  agent. A client that will ever talk to more than one should use `/v1/agents/<name>/` from the start.
- **One process per storage.** Stop `gbot serve` before `gbot chat` on the same config; the `.lock` file next to
  each storage enforces it.

### Try it

- With Claude (`gbot serve` without `--faux`), ask both agents "Who are you?" and compare: the instructions differ.
  Then set `GBOT_RESEARCH_MODEL=claude-sonnet-5-5` and restart; the researcher's answers come from Sonnet, the
  assistant's still from Haiku.
- Add a third agent to `gbot.config.ts`, say a `writer` in `agents.ts` that drafts blog posts, and restart: a
  `.data/writer.sqlite` appears, and `/v1/agents/writer/messages` answers. The other two keep their conversations.
- Give both entries in `agents` the same agent and start the server: it refuses, with `gbot: defineConfig(): two
  agents are named assistant`.
- In the example, send the email to `bot@agent.example.com` as well: a second reply arrives, from the assistant's
  address.

## Lesson 9: `email-agent`, an agent you email

The first real channel: you write to `bot@agent.example.com` from your mail client, and the agent's answer comes back
as a reply in the same thread. gbot keeps no mailbox and speaks no SMTP. SendGrid does the mail, in both directions:

- **Mail in: Inbound Parse.** SendGrid receives the email for the domain (its MX record points to SendGrid), parses
  it and POSTs it as a form to a URL you give it: gbot's webhook, `/v1/email/inbound/<secret>`.
- **Mail out: Mail Send.** gbot sends the reply with one HTTPS call to SendGrid's API, `POST /v3/mail/send`, with an
  API key.

```text
you ──mail──▶ SendGrid ──POST form──▶ /v1/email/inbound/<secret> ──▶ router ──▶ agent
you ◀──mail── SendGrid ◀──POST /v3/mail/send── delivery task ◀── answer ◀───────┘
```

Both are plain HTTP, so you can play SendGrid yourself, with `curl` for mail in and a fake Mail Send API for mail out.
That is Part 1: the real `gbot serve`, offline. Part 2 is the example, which does the same in one program. Using it
for real, with a SendGrid account and a domain, changes two settings; the end of the lesson says which.

### The files

| File | What it is | Who runs it |
| --- | --- | --- |
| [`src/agent.ts`](../examples/email-agent/src/agent.ts) | The agent, `mail-assistant` | Imported by the others |
| [`gbot.config.ts`](../examples/email-agent/gbot.config.ts) | The server: the agent with its email channel | `gbot serve` (Part 1) |
| [`fake-sendgrid.ts`](../examples/email-agent/fake-sendgrid.ts) | A stand-in for SendGrid's Mail Send API that prints each email | `node fake-sendgrid.ts` (Part 1) |
| [`src/main.ts`](../examples/email-agent/src/main.ts) | The example: server, fake SendGrid and owner in one program | `node src/main.ts` (Part 2) |

### The code: `src/agent.ts`

```ts
export default defineAgent({
	name: "mail-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are a personal assistant the user reaches by email, and on Telegram when it is set up. A message that " +
		'starts with "Subject:" is an email: your answer is sent as the reply, so write it as the body of an email: ' +
		"plain text, no subject line, no greeting longer than a word, and sign nothing. Any other message is a chat " +
		"message: answer briefly, in plain text.",
});
```

The agent doesn't know about SendGrid, threads or headers. The channel hands it the email as text, `Subject: ...`, a
blank line and the body, and mails its answer back. The instructions only say how an email answer should read: its
whole answer becomes the reply's body, so no subject line and no Markdown.

### The code: `gbot.config.ts`

```ts
export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	email: {
		from: process.env.GBOT_EMAIL_FROM ?? "bot@agent.example.com",
		// The sender's display name; the default is the agent's name, "mail-assistant".
		fromName: process.env.GBOT_EMAIL_NAME ?? "gbot-assistant",
		owners: (process.env.GBOT_EMAIL_OWNERS ?? "you@example.com").split(","),
		// SENDGRID_API_KEY and GBOT_EMAIL_SECRET are read from the environment.
	},
	...(process.env.TELEGRAM_BOT_TOKEN ? { telegram: { /* lesson 10 */ } } : {}),
});
```

Lesson 6's config with an `email` block:

- **`from`**: the agent's address. Replies come from it, and mail sent to it reaches this agent (lesson 8).
- **`owners`**: who may write to the agent. Mail from anyone else is dropped. This is the email channel's version of
  the HTTP token: being in `owners`, with a sender SendGrid could authenticate, is what makes you the owner.
- **`SENDGRID_API_KEY`**: the key for the Mail Send API. The server refuses to start without one.
- **`GBOT_EMAIL_SECRET`**: the secret in the webhook's URL. The URL is public (SendGrid has to reach it), so the
  secret is what keeps others from posting fake emails to it. Without one the agent can send mail but takes none in.

Secrets come from the environment, never the file, as with `GBOT_TOKEN`.

### Part 1: email on your server

You need three terminals in `examples/email-agent`: the fake SendGrid, the server, and one to play SendGrid's
Inbound Parse. Stop any other server using this directory's storage first.

**Terminal 1, the fake SendGrid.** `--down 1` makes it answer the first request with a 503, an outage, so you see a
retry:

```bash
node fake-sendgrid.ts --down 1
```

```text
fake SendGrid on http://127.0.0.1:3025, down for the first 1
```

**Terminal 2, the server.** The same `gbot serve --faux` as lesson 6, with the email settings. `SENDGRID_API_BASE`
points the server at the fake instead of `https://api.sendgrid.com`, so any key will do:

```bash
export GBOT_TOKEN=tutorial-token-0123456789 GBOT_LISTEN=127.0.0.1:8789
export SENDGRID_API_KEY=SG.fake-key-for-the-tutorial SENDGRID_API_BASE=http://127.0.0.1:3025
export GBOT_EMAIL_SECRET=tutorial-inbound-secret-0123 GBOT_EMAIL_OWNERS=you@example.com
gbot serve --faux
```

```text
gbot: mail-assistant serving on http://127.0.0.1:8789, storage /home/marco/Development/gbot/examples/email-agent/.data
gbot: Ctrl-C to stop.
```

**Terminal 3, you and SendGrid.** Inbound Parse POSTs a `multipart/form-data` form, one field per part of the email.
`curl -F` makes the same form. This function sends one email; you give it the Message-ID, the sender and how the
sender's authentication went:

```bash
U=http://127.0.0.1:8789/v1/email/inbound/tutorial-inbound-secret-0123
inbound() { # inbound <message-id> <from> <dkim> <spf> [url]
  curl -s -w ' %{http_code}\n' "${5:-$U}" \
    -F "from=$2" -F 'to=bot@agent.example.com' -F 'subject=Lunch' \
    -F $'text=Where should we have lunch on Friday?\n\nOn Mon, Bot wrote:\n> an older message' \
    -F "headers=Message-ID: <$1>"$'\n' \
    -F "envelope={\"to\":[\"bot@agent.example.com\"],\"from\":\"$(sed 's/.*<\(.*\)>/\1/' <<<"$2")\"}" \
    -F "dkim=$3" -F "SPF=$4"
}
```

The fields are the ones SendGrid sends: `from`, `to`, `subject` and `text` as in the email; `headers`, the raw
headers, where gbot finds the `Message-ID`; `envelope`, the addresses of the SMTP delivery itself, which name the
recipient for sure (lesson 8 routes by it); and `dkim` and `SPF`, SendGrid's verdict on whether the sender is who the
From says.

**Email the agent:**

```bash
inbound lunch-1@example.com 'You <you@example.com>' '{@example.com : pass}' pass
```

```text
ok 200
```

The webhook answers once the email is stored as a message, before the agent answers: SendGrid doesn't wait for
replies. In terminal 2, the first try at sending the reply meets the outage:

```text
gbot: email: sending failed (attempt 1), retrying in 10 s: SendGrid answered 503: try again later
```

Ten seconds later, terminal 1 gets it:

```text
17:21:53 503: down (0 more), the server will retry
17:22:03 202: an email to send
  from:        gbot-assistant <bot@agent.example.com>
  to:          you@example.com
  subject:     Re: Lunch
  In-Reply-To: <lunch-1@example.com>
  References:  <lunch-1@example.com>
  key:         Bearer SG.fak...
  | echo: Subject: Lunch
  |
  | Where should we have lunch on Friday?
```

What to read in it:

- **A reply, threaded.** `Re: Lunch`, with `In-Reply-To` and `References` naming your email's Message-ID: that's
  what makes your mail client show it under your email.
- **What the agent got.** The echo model repeats its input: `Subject: Lunch`, a blank line, and the body *without*
  "On Mon, Bot wrote:" and the `>` line. The channel cuts the quoted earlier message, which the agent already has in
  its conversation.
- **The retry.** A failed send is retried after 10 s, then 1 minute, and longer each time, for about 22 hours.

**SendGrid retries, strangers, forgeries and guesses.** Send these four:

```bash
inbound lunch-1@example.com 'You <you@example.com>' '{@example.com : pass}' pass   # the same email again
inbound eve-1@evil.example 'Eve <eve@evil.example>' '{@evil.example : pass}' pass  # someone else
inbound forged-1@evil.example 'You <you@example.com>' '' fail                      # your From, not from you
inbound x-1@example.com 'You <you@example.com>' '{@example.com : pass}' pass http://127.0.0.1:8789/v1/email/inbound/a-guess-0000000000
```

```text
ok 200
dropped 200
dropped 200
not found 404
```

And terminal 2:

```text
gbot: email: dropped: eve@evil.example is not an owner
gbot: email: dropped: mail from you@example.com passed neither DKIM nor SPF for its domain
```

- **The same email again** is what SendGrid does when a webhook times out. Its Message-ID makes it the message
  `email:<lunch-1@example.com>`, which is stored already: a repeat (lesson 6), with no second answer and no second
  reply.
- **A stranger** is dropped: not in `owners`.
- **A forgery** is dropped too. Anyone can write `From: you@example.com`; what they can't do is pass DKIM (a
  signature by your domain) or SPF (sent from a server your domain allows). SendGrid checks both, and gbot takes mail
  as the owner's only if one passed for the sender's domain.
- **A wrong secret** gets a 404, as if there were no webhook.

Dropped mail still gets a 200, so SendGrid doesn't retry it for three days. Drops are logged; mail that went through
leaves no log line.

**Look at the storage**:

```bash
sqlite3 -readonly .data/mail-assistant.sqlite "select record from submissions order by id" | jq -r '.requestId'
sqlite3 -readonly .data/mail-assistant.sqlite "select record from entries order by id" | jq -c 'select(.kind == "gbot.input") | .model[0].content'
sqlite3 -readonly .data/mail-assistant.sqlite "select record from tasks where kind = '\"gbot.delivery\"'" | jq -c '{id, input, state: .state.status, result: .state.outcome.result}'
```

```text
email:<lunch-1@example.com>
"Subject: Lunch\n\nWhere should we have lunch on Friday?"
{"id":11,"input":{"channel":"email","target":{"to":"you@example.com","subject":"Re: Lunch","inReplyTo":"<lunch-1@example.com>"},"submissionId":9},"state":"terminal","result":{"sent":true,"answerId":13}}
```

One submission for five posts: only the owner's real email got in. The reply is a `gbot.delivery` task, a durable
task like lesson 2's tool calls: its input says where the answer goes and which submission's answer it is, and it
ends once SendGrid has taken the email. Between attempts it sleeps in storage, as lesson 4's reminder did.

**So a reply survives a restart.** Stop the fake SendGrid (Ctrl-C in terminal 1), so sending fails, and email the
agent:

```bash
curl -s -w ' %{http_code}\n' $U -F 'from=You <you@example.com>' -F 'to=bot@agent.example.com' -F 'subject=Dinner' \
  -F 'text=And dinner?' -F $'headers=Message-ID: <dinner-1@example.com>\n' \
  -F 'envelope={"to":["bot@agent.example.com"],"from":"you@example.com"}' -F 'dkim={@example.com : pass}' -F SPF=pass
```

Terminal 2 says `email: sending failed (attempt 1), retrying in 10 s: fetch failed`. Within those 10 s, stop the
server with Ctrl-C. The reply's delivery sleeps in storage:

```bash
sqlite3 -readonly .data/mail-assistant.sqlite "select record from tasks where kind = '\"gbot.delivery\"'" | jq -c '{id, subject: .input.target.subject, state: .state.status}'
```

```text
{"id":11,"subject":"Re: Lunch","state":"terminal"}
{"id":18,"subject":"Re: Dinner","state":"sleeping"}
```

Start the fake SendGrid (`node fake-sendgrid.ts`) and the server (`gbot serve --faux`) again. The delivery wakes,
and terminal 1 prints the `Re: Dinner` reply. Nothing asked the agent again: the answer was stored, only its sending
was owed.

### Part 2: the example

`node src/main.ts` does Part 1 in one program: it starts the server with an email channel, runs a fake SendGrid that
is down for the first request, and posts four emails as Inbound Parse would, the owner's, its retry, a stranger's and
a forged one:

```bash
node src/main.ts
```

```text
webhook 200: the owner's email
webhook 200: SendGrid retries it
email: dropped: eve@evil.example is not an owner
webhook 200: a stranger
email: sending failed (attempt 1), retrying in 200 ms: SendGrid answered 503: try again later
email: dropped: mail from owner@example.com passed neither DKIM nor SPF for its domain
webhook 200: forged From
sendgrid: to owner@example.com, "Re: Quick question" (in reply to <q1@example.com>): "echo: Subject: Quick question\n\nWhat is gbot?"
replies sent: 1
storage: /home/marco/Development/gbot/examples/email-agent/.data/mail-assistant.sqlite
```

The code is lesson 8's, with one agent. Two settings exist for programs like it:
`startGbot(config, { sendgrid: { apiBase } })` is `SENDGRID_API_BASE` from code, and `retryDelaysMs: [200]` retries
after 200 ms instead of 10 s, so the program doesn't wait.

### For real

To send real email you need one key, `SENDGRID_API_KEY`. SendGrid sends only from a domain you have proven is yours,
so the key comes with some DNS records. For the agent to receive mail as well, which is how your emails reach it, it
also needs a secret of your own and a public URL.

| Variable | What it is | Needed for |
| --- | --- | --- |
| `SENDGRID_API_KEY` | A SendGrid API key with only **Mail Send**; it starts with `SG.` | Sending |
| `GBOT_EMAIL_FROM` | The agent's address, on the domain you authenticated, such as `bot@agent.yourdomain.com` | Sending |
| `GBOT_EMAIL_OWNERS` | Your addresses, separated by commas | Receiving: who may write to the agent |
| `GBOT_EMAIL_SECRET` | Not a SendGrid key: a random string you make, which ends the webhook's URL | Receiving |
| `ANTHROPIC_API_KEY` | Claude, so replies are answers rather than `--faux` echoes | Real answers |
| `GBOT_TOKEN` | The HTTP API's token (lesson 6) | The API |

`SENDGRID_API_BASE` stays unset, so the server talks to the real SendGrid.

**1. Authenticate the domain.** In SendGrid, **Settings → Sender Authentication → Authenticate Your Domain**:

- Use a subdomain such as `agent.yourdomain.com`, so your normal mail is untouched.
- Turn link branding off.
- Add the three CNAME records SendGrid shows to your DNS, as DNS only (on Cloudflare, the grey cloud, not proxied).

**2. Make the key.** In **Settings → API Keys → Create API Key**:

- Choose **Restricted Access**, and give only **Mail Send** Full Access.
- Copy the key now: SendGrid shows it only once.

A SendGrid account whose free trial ended can't send (`401 Maximum credits exceeded`) until it has a plan.

**3. Put the secrets in an env file**, outside the repository and readable only by you (the manual's "Running gbot on
a server" uses the same file):

```bash
mkdir -p ~/.config/gbot && chmod 700 ~/.config/gbot
touch ~/.config/gbot/gbot.env && chmod 600 ~/.config/gbot/gbot.env
openssl rand -hex 32     # twice: one for GBOT_TOKEN, one for GBOT_EMAIL_SECRET
```

`~/.config/gbot/gbot.env` holds `KEY=value` lines, without `export`:

```text
ANTHROPIC_API_KEY=sk-ant-...
SENDGRID_API_KEY=SG....
GBOT_TOKEN=<the first random hex>
GBOT_EMAIL_SECRET=<the second random hex>
GBOT_EMAIL_FROM=bot@agent.yourdomain.com
GBOT_EMAIL_OWNERS=you@yourdomain.com
```

**4. Check the key, before gbot is involved.** One email straight through SendGrid's Mail Send API, to you:

```bash
(set -a; . ~/.config/gbot/gbot.env
 curl -s -w '%{http_code}\n' https://api.sendgrid.com/v3/mail/send \
   -H "Authorization: Bearer $SENDGRID_API_KEY" -H 'content-type: application/json' \
   -d "{\"personalizations\":[{\"to\":[{\"email\":\"$GBOT_EMAIL_OWNERS\"}]}],\"from\":{\"email\":\"$GBOT_EMAIL_FROM\"},\"subject\":\"SendGrid test\",\"content\":[{\"type\":\"text/plain\",\"value\":\"It works.\"}]}")
```

`set -a` exports every variable the file sets, and the parentheses keep them in that subshell, out of your shell. The
answer:

| Code | Means |
| --- | --- |
| `202` | The key and the domain are fine: the email is on its way to your inbox |
| `401` | A wrong key, or a trial that ended |
| `403` | A key without Mail Send, or a `from` that is not on the authenticated domain |

**5. Start the server with the file**, in `examples/email-agent`:

```bash
(set -a; . ~/.config/gbot/gbot.env; exec node ../../packages/server/src/cli.ts serve)
```

Only this process sees the secrets. It's the `gbot` alias written out, because `exec` doesn't expand aliases. Now the
agent can send: replies, `send_to_user` notifications, and (with `email.send`, lesson 12) emails to others.

**6. To receive mail**, three more things, all in the manual's [Email](PROGRAMMERS_MANUAL.md#email) section:

- **An MX record** `agent.yourdomain.com → mx.sendgrid.net`, priority 10, DNS only, so mail for the domain goes to
  SendGrid.
- **A public URL for the server**, since SendGrid must reach the webhook: the Cloudflare Tunnel, a later lesson.
- **Inbound Parse**, in **Settings → Inbound Parse → Add Host & URL**: the domain `agent.yourdomain.com`, the URL
  `https://gbot.yourdomain.com/v1/email/inbound/<GBOT_EMAIL_SECRET>`, spam check off, and "POST the raw, full MIME
  message" off.

Then email `bot@agent.yourdomain.com` from an owner address, and the reply arrives in your mail client, threaded.

### Rules

- **The webhook answers once the message is stored.** Not when the agent has answered: SendGrid retries a webhook
  that is slow or fails, and a retry is dropped as a repeat by its Message-ID.
- **Being an owner takes two things:** an address in `owners`, and a sender SendGrid authenticated (DKIM or SPF for
  that domain). Don't turn off `requireAuth` unless all your mail comes from a domain without either.
- **Dropped mail gets 200.** A 4xx or 5xx would make SendGrid retry it for days. The log says why it was dropped.
- **Replies are durable deliveries.** A failed send is retried for about 22 hours, and one owed when the server stops
  is sent by the next start.
- **Keep the secret secret.** Anyone with the Inbound Parse URL can post an email to it. They still have to pass the
  owner and authentication checks, but the secret keeps the URL from being guessed.
- **Answers are plain text.** The agent's whole answer is the reply's body; its instructions say so.

### Try it

- With Claude (`gbot serve` without `--faux`), email it a real question and read the reply in terminal 1. Does it
  follow the instructions: no subject line, no signature?
- Ask by email for a reminder in 2 minutes. When it fires, the agent's `send_to_user` arrives as a new email, titled
  `From gbot-assistant` (the config's `fromName`), not as a reply.
- Reply to the reply: send a second email with `subject=Re: Lunch` and an `In-Reply-To` header for
  `<lunch-1@example.com>`. It's a new message to the agent, in the same conversation.
- Start the fake with `--down 3` and watch the waits grow in terminal 2: 10 s, then 1 minute, then 5 minutes.

## Lesson 10: `telegram-agent`, an agent you message on Telegram

The second real channel: you message the agent's own bot from Telegram on your phone, and the answer comes back in the
chat, as a reply to your message. As with email, gbot runs no Telegram client. Telegram's Bot API does the work, in
both directions:

- **Messages in: a webhook.** Telegram POSTs each update for the bot, as JSON, to a URL gbot gave it:
  `/v1/telegram/webhook`, with a secret in the `X-Telegram-Bot-Api-Secret-Token` header.
- **Messages out: the Bot API.** gbot sends the answer with one HTTPS call, `POST /bot<token>/sendMessage`. The bot's
  token is in the URL.

```text
you ──message──▶ Telegram ──POST update──▶ /v1/telegram/webhook ──▶ router ──▶ agent
you ◀──message── Telegram ◀──POST /bot<token>/sendMessage── delivery task ◀── answer ◀──┘
```

Both are plain HTTP again, so Part 1 plays Telegram the way lesson 9 played SendGrid: `curl` for updates and a fake
Bot API for answers. Part 2 is the example, and the end of the lesson makes a real bot.

### The files

| File | What it is | Who runs it |
| --- | --- | --- |
| [`src/agent.ts`](../examples/telegram-agent/src/agent.ts) | The agent, `telegram-assistant` | Imported by the others |
| [`gbot.config.ts`](../examples/telegram-agent/gbot.config.ts) | The server: the agent with its Telegram channel | `gbot serve` (Part 1) |
| [`fake-telegram.ts`](../examples/telegram-agent/fake-telegram.ts) | A stand-in for the Bot API that prints each message the bot sends | `node fake-telegram.ts` (Part 1) |
| [`src/main.ts`](../examples/telegram-agent/src/main.ts) | The example: server, fake Bot API and owner in one program | `node src/main.ts` (Part 2) |

### The code: `src/agent.ts`

```ts
export default defineAgent({
	name: "telegram-assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions:
		"You are a personal assistant the user reaches on Telegram, usually from a phone. Answer like a chat message: " +
		"short, plain text, no headings and no Markdown tables.",
});
```

Like lesson 9's agent, it knows nothing about its channel except how an answer should read. gbot sends answers as
plain text, without Telegram's Markdown parsing, so nothing the model writes can fail to send; `**bold**` would show
as asterisks. Hence "plain text".

### The code: `gbot.config.ts`

```ts
export default defineConfig({
	agent,
	model: { provider: "anthropic", modelId: process.env.GBOT_MODEL ?? "claude-haiku-5-5" },
	storage: ".data",
	http: { listen: process.env.GBOT_LISTEN ?? "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	telegram: {
		// Your Telegram user ID, as a number; message @userinfobot to learn it. Several are separated by commas.
		owners: (process.env.GBOT_TELEGRAM_OWNERS ?? "0").split(",").map(Number),
		// gbot registers the webhook with Telegram at each start.
		webhookUrl: process.env.GBOT_TELEGRAM_WEBHOOK_URL,
		// TELEGRAM_BOT_TOKEN and GBOT_TELEGRAM_SECRET are read from the environment.
	},
});
```

The `telegram` block, beside lesson 9's `email` block:

- **`owners`**: the Telegram user IDs that may message the agent, numbers rather than usernames, since a username can
  be changed and given to someone else. Telegram vouches for the sender of each update, so there is no DKIM or SPF
  to check: an owner's ID is enough.
- **`TELEGRAM_BOT_TOKEN`**: the bot's token from @BotFather, `<bot id>:<secret>`. It is the bot: whoever has it can
  send as the bot and read its updates. The server refuses to start without one.
- **`GBOT_TELEGRAM_SECRET`**: the webhook's secret. Telegram sends it in a header with every update, and gbot answers
  `401` to a request without it. Without one the agent can send messages but takes none in.
- **`webhookUrl`**: the public `https://` address of the webhook. When set, gbot tells Telegram (`setWebhook`, with
  the secret) at each start, so you never register it by hand.

### Part 1: Telegram on your server

Three terminals in `examples/telegram-agent`: the fake Bot API, the server, and one to play Telegram.

**Terminal 1, the fake Telegram.** `--down 1` makes the first `sendMessage` fail with a 502:

```bash
node fake-telegram.ts --down 1
```

```text
fake Telegram on http://127.0.0.1:3026, down for the first 1
```

**Terminal 2, the server.** `TELEGRAM_API_BASE` points it at the fake instead of `https://api.telegram.org`, so any
token of the right shape will do. The webhook URL is never visited here: the fake only prints it.

```bash
export GBOT_TOKEN=tutorial-token-0123456789 GBOT_LISTEN=127.0.0.1:8790
export TELEGRAM_BOT_TOKEN=123456:fake-token-for-the-tutorial TELEGRAM_API_BASE=http://127.0.0.1:3026
export GBOT_TELEGRAM_SECRET=tutorial-webhook-secret-0123 GBOT_TELEGRAM_OWNERS=1001
export GBOT_TELEGRAM_WEBHOOK_URL=https://gbot.example.com/v1/telegram/webhook
gbot serve --faux
```

```text
gbot: telegram-assistant serving on http://127.0.0.1:8790, storage /home/marco/Development/gbot/examples/telegram-agent/.data
gbot: Ctrl-C to stop.
```

Before it took any message, the server registered its webhook. Terminal 1:

```text
05:49:02 setWebhook, bot 123456:fak...: https://gbot.example.com/v1/telegram/webhook
```

**Terminal 3, you and Telegram.** An update is JSON: its `update_id`, Telegram's count of the bot's updates, and the
message, with its own `message_id` in the chat, the sender and the chat. This function sends one:

```bash
U=http://127.0.0.1:8790/v1/telegram/webhook
update() { # update <update-id> <from> <text> [chat-type] [secret]
  curl -s -w ' %{http_code}\n' $U -H 'content-type: application/json' \
    -H "X-Telegram-Bot-Api-Secret-Token: ${5:-tutorial-webhook-secret-0123}" \
    -d "{\"update_id\":$1,\"message\":{\"message_id\":${1}0,\"from\":{\"id\":$2},\"chat\":{\"id\":$2,\"type\":\"${4:-private}\"},\"text\":\"$3\"}}"
}
```

In a private chat the chat's ID is the user's, so `$2` is both. The message ID is the update ID with a 0 after it,
only so the two are told apart below.

**Message the agent**, as user 1001, the owner:

```bash
update 1 1001 'Where should we have lunch on Friday?'
```

```text
ok 200
```

The webhook answers once the message and the delivery of its answer are stored. Terminal 2 meets the outage:

```text
gbot: telegram: sending failed (attempt 1), retrying in 10 s: Telegram sendMessage answered 502: {"ok":false,"description":"Bad Gateway"}
```

and 10 seconds later terminal 1 gets the answer:

```text
05:49:03 502: down (0 more), the server will retry
05:49:13 sendMessage, bot 123456:fak...: message 101 to chat 1001, a reply to message 10
  | echo: Where should we have lunch on Friday?
  buttons: 👍 | 👎
```

- **A reply** to message 10, yours: Telegram shows it under your message, quoted.
- **What the agent got:** just the text. A chat message has no subject and nothing quoted to cut.
- **Thumbs buttons** under the answer: the rating of lesson 5, as two taps.
- **The retry** is lesson 9's: 10 s, 1 minute, and longer each time, for about 22 hours.

**Telegram again, a stranger, a group, a guess.**

```bash
update 1 1001 'Where should we have lunch on Friday?'          # the same update again
update 2 666 'Hi bot'                                          # someone else
update 3 1001 'Hi all' group                                   # the owner, in a group chat
update 4 1001 'Hi' private wrong-secret-0123456789             # not Telegram
```

```text
ok 200
dropped 200
dropped 200
unauthorized 401
```

And terminal 2:

```text
gbot: telegram: dropped: user 666 is not an owner
gbot: telegram: dropped: a message in a group chat
```

- **The same update again** is what Telegram does when the webhook fails or is slow. Its `update_id` makes it the
  message `telegram:1`, which is stored already: a repeat, with no second answer.
- **A stranger** is dropped. Anyone can find a bot and message it; only `owners` reach the agent.
- **A group** is dropped too, even from the owner: a bot added to a group would otherwise answer everyone in it.
  `telegram.groups: true` takes group messages that mention the bot, as background messages.
- **Without the secret** the request isn't from Telegram: `401`.

Dropped updates get a 200 so Telegram doesn't keep delivering them.

**Tap 👍.** A tap is an update too, a `callback_query` with the button's data, `gbot:fb:1:telegram:1`: thumbs up (1)
on the answer to message `telegram:1`:

```bash
curl -s -w ' %{http_code}\n' $U -H 'content-type: application/json' \
  -H 'X-Telegram-Bot-Api-Secret-Token: tutorial-webhook-secret-0123' \
  -d '{"update_id":5,"callback_query":{"id":"q1","from":{"id":1001},"data":"gbot:fb:1:telegram:1","message":{"message_id":101,"chat":{"id":1001}}}}'
```

```text
ok 200
```

Terminal 2 records it, and terminal 1 shows the two calls that answer the tap: the "Thanks!" notice Telegram shows
for a moment, and the buttons replaced so the choice shows (and can still be changed):

```text
gbot: feedback: explicit 1 on message:telegram:1 (telegram)
gbot: telegram: feedback telegram:1: thumbs up
```

```text
05:49:15 answerCallbackQuery, bot 123456:fak...: tap q1 answered "Thanks!"
05:49:15 editMessageReplyMarkup, bot 123456:fak...: message 101, buttons now 👍 ✓ | 👎
```

**Look at the storage**:

```bash
sqlite3 -readonly .data/telegram-assistant.sqlite "select record from submissions order by id" | jq -r '.requestId'
sqlite3 -readonly .data/telegram-assistant.sqlite "select record from entries order by id" | jq -c 'select(.kind == "gbot.input") | .model[0].content'
sqlite3 -readonly .data/telegram-assistant.sqlite "select record from tasks where kind = '\"gbot.delivery\"'" | jq -c '{id, input, state: .state.status, result: .state.outcome.result}'
sqlite3 -readonly .data/telegram-assistant.sqlite "select r.content from document_revisions r join documents d on d.id = r.document_id where d.kind = '\"gbot.feedback\"' order by r.seq" | jq -c .
```

```text
telegram:1
"Where should we have lunch on Friday?"
{"id":11,"input":{"channel":"telegram","target":{"chatId":1001,"replyTo":10,"feedback":"telegram:1"},"key":"chat:1001","submissionId":9},"state":"terminal","result":{"sent":true,"answerId":13}}
{"turns":{"message:telegram:1":{"ref":{"message":"telegram:1"},"signals":[{"score":1,"kind":"explicit","source":"telegram","weight":1,"at":"2026-11-15T13:49:15.588Z"}]}},"judged":[]}
```

One submission for six posts. The delivery is lesson 9's `gbot.delivery` task with a Telegram target: the chat, the
message to reply to, and which message the thumbs rate. Its `key`, `chat:1001`, names where the answer goes: two
quick messages share one answer, and the key makes it go to the chat once, not once per message. The rating is the `gbot.feedback` document of lesson 5,
with `source: "telegram"`.

**An owed answer survives a restart.** Stop the fake (Ctrl-C in terminal 1) and send a message:

```bash
update 6 1001 'And dinner?'
```

Terminal 2 says `telegram: sending failed (attempt 1), retrying in 10 s: fetch failed`. Within the 10 s, stop the
server with Ctrl-C:

```bash
sqlite3 -readonly .data/telegram-assistant.sqlite "select record from tasks where kind = '\"gbot.delivery\"'" | jq -c '{id, replyTo: .input.target.replyTo, state: .state.status}'
```

```text
{"id":11,"replyTo":10,"state":"terminal"}
{"id":19,"replyTo":60,"state":"sleeping"}
```

Start the fake (`node fake-telegram.ts`) and the server (`gbot serve --faux`) again. Terminal 1 shows `setWebhook`,
then the owed answer, still a reply to message 60:

```text
05:50:05 sendMessage, bot 123456:fak...: message 101 to chat 1001, a reply to message 60
  | echo: And dinner?
  buttons: 👍 | 👎
```

### Part 2: the example

`node src/main.ts` does Part 1 in one program: a fake Bot API, the server, and four updates, the owner's, its repeat,
a stranger's and one without the secret:

```bash
node src/main.ts
```

```text
webhook 200: the owner's message
webhook 200: Telegram delivers it again
telegram: dropped: user 666 is not an owner
telegram: sendMessage to chat 1001 (reply to message 10): "echo: What is gbot?"
webhook 200: a stranger
webhook 401: no secret, not Telegram
messages sent: 1
storage: /home/marco/Development/gbot/examples/telegram-agent/.data/telegram-assistant.sqlite
```

The code is lesson 9's with Telegram's shapes: `startGbot(config, { telegram: { apiBase } })` is
`TELEGRAM_API_BASE` from code, and `telegram: { botToken, owners, webhookSecret }` in the config gives the secrets
directly, as a test would, instead of from the environment.

### For real

A real bot needs two things from Telegram, a token and your user ID, and two of your own, a secret and a public URL.

| Variable | What it is | Where it comes from |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | The bot's token, `<bot id>:<secret>` | @BotFather |
| `GBOT_TELEGRAM_OWNERS` | Your Telegram user ID, a number; several separated by commas | @userinfobot |
| `GBOT_TELEGRAM_SECRET` | A random string you make, 16 to 256 letters, digits, `-` or `_` | `openssl rand -hex 32` |
| `GBOT_TELEGRAM_WEBHOOK_URL` | `https://gbot.yourdomain.com/v1/telegram/webhook` | Your tunnel |
| `ANTHROPIC_API_KEY`, `GBOT_TOKEN` | Claude, and the HTTP API's token | Lessons 6 and 9 |

`TELEGRAM_API_BASE` stays unset, so the server talks to the real Bot API.

**1. Make the bot.** In Telegram, open a chat with **@BotFather** (the one with the blue check) and send `/newbot`.
It asks for a name, shown in chats, and a username, which must end in `bot`, such as `marco_gbot`. Its answer holds
the token, a line like `7012345678:AAH...`. Anyone with it controls the bot; if it leaks, `/revoke` in @BotFather
makes a new one.

**2. Learn your user ID.** Message **@userinfobot**; it answers with your ID, a number like `123456789`.

**3. Put them in the env file** of lesson 9, `~/.config/gbot/gbot.env`, with a new secret (`openssl rand -hex 32`):

```text
TELEGRAM_BOT_TOKEN=7012345678:AAH...
GBOT_TELEGRAM_OWNERS=123456789
GBOT_TELEGRAM_SECRET=<the random hex>
GBOT_TELEGRAM_WEBHOOK_URL=https://gbot.yourdomain.com/v1/telegram/webhook
```

**4. Check the token**, before gbot is involved:

```bash
(set -a; . ~/.config/gbot/gbot.env; curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getMe" | jq .)
```

A good token answers `{"ok": true, "result": {"id": 7012345678, "is_bot": true, ..., "username": "marco_gbot"}}`; a
wrong one, `{"ok": false, "error_code": 401, "description": "Unauthorized"}`.

**5. Give the server a public URL.** Telegram must reach the webhook over HTTPS, so the server needs the Cloudflare
Tunnel, a later lesson, with `gbot.yourdomain.com` pointing at it. Telegram keeps the updates it couldn't deliver for
24 hours, so a server that is down for a while misses nothing.

**6. Start the server with the file**, in `examples/telegram-agent`:

```bash
(set -a; . ~/.config/gbot/gbot.env; exec node ../../packages/server/src/cli.ts serve)
```

It registers the webhook at start; if Telegram refuses, a wrong token for one, the start stops with Telegram's
reason. A `webhookUrl` that isn't `https://` is refused before that, by gbot. Then open your bot in Telegram, press **Start** and say hello. `/start`, the message the
button sends, is a message like any other, and the agent answers it.

If no answer comes, ask Telegram how its last delivery went:

```bash
(set -a; . ~/.config/gbot/gbot.env; curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getWebhookInfo" | jq .result)
```

`url` should be yours. `pending_update_count` counts updates waiting, and `last_error_message` says why the last
delivery failed: a URL the tunnel doesn't serve, or `401` for a secret that doesn't match the running server.

### Rules

- **The webhook answers once the message is stored**, with its answer's delivery. Until then a failure gets Telegram
  to deliver the update again, and a delivery of a stored update is a repeat by its `update_id`.
- **Owners are user IDs**, numbers, never usernames.
- **Private chats only**, unless `groups: true`.
- **Dropped updates get 200**, so Telegram stops delivering them; a missing secret gets `401`.
- **Answers are plain text**, split into messages of at most 4096 characters, the first a reply to yours.
- **Answers are durable deliveries**, retried for about 22 hours and sent after a restart.
- **One bot per agent.** A server with several agents gives each its own bot and webhook,
  `/v1/telegram/<agent>/webhook`, and refuses two agents with the same token.
- **Keep the token secret.** It is in every Bot API URL, so gbot never logs a URL, and replaces the token with
  `<token>` in Telegram's error messages.

### Try it

- With Claude (`gbot serve` without `--faux`), ask a real question and read the answer in terminal 1. Is it short
  and free of Markdown, as the instructions say?
- Ask for a reminder in 2 minutes. When it fires, `send_to_user` arrives in the chat as a new message, not a reply:
  it answers nothing you sent.
- Send a long message, `update 10 1001 "$(printf 'word %.0s' {1..1000})"`. The echo is 5,000 characters, more than
  one Telegram message holds, so terminal 1 shows two `sendMessage` calls: the first a reply to yours, the second with
  the buttons.
- Change your mind: post the tap again with `gbot:fb:0:telegram:1`. The buttons change to `👍 | 👎 ✓`, and in the
  feedback document the thumbs down replaces the thumbs up.
- Put the lessons together: lesson 9's `email-agent` config takes a `telegram` block when `TELEGRAM_BOT_TOKEN` is
  set, so `mail-assistant` answers on both channels, in one conversation.
