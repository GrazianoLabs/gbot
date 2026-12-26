---
name: build-gbot-agent
description: Build an agent on gbot in a project that installed the gbot release from its tarballs (@gbot/sdk, @gbot/server, @gbot/computer). Use when asked to create, scaffold, test, evaluate or deploy a gbot agent (defineAgent, gbot.config.ts, gbot serve, gbot chat, gbot attach, gbot eval), or to add tools, approvals, memory, routines, MCP servers, users, channels (HTTP, email, Telegram) or a Firecracker computer to one.
---

<!-- Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0 -->

# Build an agent on gbot

gbot hosts agents as durable workflows: every model turn, tool call and piece of state is committed before anything
is shown, so a killed process picks up where it stopped. An agent is a TypeScript module made with `defineAgent()`;
a `gbot.config.ts` next to it says how the server runs it (model, storage, computer, channels, users, approvals, MCP,
routines). You build one in this project, prove it offline on a scripted model, grade it with an eval suite, then run
it live.

This skill is for a project that uses the gbot **library release**: the packages come from tarballs in the project's
`vendor/` directory, not from a registry or a gbot checkout. Everything you need is in this skill's folder:

| File | What it is |
| --- | --- |
| [references/PROGRAMMERS_MANUAL.md](references/PROGRAMMERS_MANUAL.md) | The Programmer's Manual of this release. Long: search it for headings, do not read it whole |
| [references/ARCHITECTURE.md](references/ARCHITECTURE.md) | How gbot works inside, for when the manual is not enough |
| [references/features.md](references/features.md) | For each feature, the manual section and the config fields or exports that do it |
| [template/](template/) | The starter agent: `package.json`, `src/agent.ts`, `gbot.config.ts`, `src/main.ts`, `src/suite.ts` |

Work through the steps in order. Each one ends with something that runs.

## 1. Get oriented

1. Check the install. The project's `package.json` should depend on `@gbot/sdk`, `@gbot/server` and `@gbot/computer`
   as `file:vendor/gbot-<name>-<version>.tgz`, and `node_modules/@gbot/server` should exist. Run `npx gbot --version`
   and `node --version` (22.19 or later). If gbot is not installed, follow "Installing a release" in the manual: ask
   the user for the release files if `vendor/` does not have them. Never install `@gbot/*` from npm: those names on
   the registry are not this library.
2. Read the project's own `CLAUDE.md` or `AGENTS.md`, if it has one: its rules apply to the agent too.
3. Read these sections of the manual (search for the headings): "Starter agent", "3. Concepts", "4. Defining an
   agent", "The config file" (its field table), "7. Tools" with "Approvals", "12. Durability rules", and "Evaluating
   agents". Read others when a step needs them; [references/features.md](references/features.md) says which.
4. Check APIs in the installed type declarations, not from memory or GitHub: `node_modules/@gbot/*/dist/*.d.ts`, and
   the README, CHANGELOG and `.d.ts` files of `node_modules/@earendil-works/pi-durable` and `pi-ai`. The manual's
   "13. API reference" lists every gbot export.

## 2. Get the specifics

Before writing code, make sure you know these six things. Ask the user for whatever is missing, in one message:

1. **Purpose:** what the agent does and what a good outcome looks like.
2. **Users:** who talks to it, their roles (`owner`, `member`, `guest`), and their channels (HTTP, email, Telegram).
3. **Tools and data:** the tools it needs, the APIs and MCP servers it connects to, and whether it needs a computer (a
   local directory, or a Firecracker microVM, which needs Linux x86_64 with KVM).
4. **Approvals:** which actions must wait for the owner: sending email, publishing, paying, changing records.
5. **Routines:** anything it does on a schedule.
6. **Success:** the eval cases that show it works, including the attacks or mistakes it must refuse.

Then say in a few lines what you will build and which manual sections you are following.

## 3. Scaffold the agent

Start from [template/](template/), a small working agent with one tool (an order desk):

| File | What it is |
| --- | --- |
| `package.json` | Scripts `start`, `serve`, `attach`, `eval`, `eval:faux`; the gbot tarballs and the pinned pi packages |
| `src/agent.ts` | `defineAgent()` with its tools and instructions |
| `gbot.config.ts` | `defineConfig()`: how `gbot serve` runs the agent for real |
| `src/suite.ts` | `defineSuite()` with the eval cases, and `fauxModels()`, the scripted offline model |
| `src/main.ts` | Starts the server from the config on a temporary storage, asks over the HTTP API, prints the answers |

- **A new project:** copy the template's files to the project root. Make the `@gbot/*` versions in `package.json`
  match the tarballs in `vendor/`, then run `npm install`.
- **An existing project:** merge the template's `dependencies` and `scripts` into its `package.json` (it must have
  `"type": "module"`), and put the agent's files in a folder of their own, such as `agents/<name>/`. Run the server
  with `npx gbot serve --config agents/<name>/gbot.config.ts`. Node finds `@gbot/*` in the project's `node_modules`
  from any folder below it.
- With pnpm, also add the `pnpm.overrides` that "Installing a release" shows, so `@gbot/server` finds its siblings in
  `vendor/`.

Rename `my-agent` everywhere: the agent's `name`, the suite's `name`, the temp directory prefix in `main.ts`. Add
`.data/` and `.eval/` to `.gitignore`. Run `node src/main.ts` (in the agent's folder): it must print answers before
you change anything.

Grow it one piece at a time, running `node src/main.ts` after each:

- **Tools:** `defineTool()` from `@earendil-works/pi-durable`, parameters as `Type.Object(...)` from `typebox`. Mark
  reads and idempotent writes `replay: "safe"`; leave it off for side effects (sending, charging, deleting), so a crash
  mid-call tells the model instead of repeating the call. Throw errors that tell the model what to do next.
- **Approvals:** wrap a tool in `requireApproval()` from `@gbot/sdk`, or gate an extension's or MCP server's tool by
  name with `approvals: { tools: [...] }` in the config. Offline, approve or deny through `POST /v1/approvals/<code>`
  on the HTTP API from `main.ts`. Without a server, a gated tool refuses every call.
- **Config features:** memory and skills, routines, email, Telegram, users and roles, MCP servers, secrets, budgets,
  turn limits and the computer are all fields of `gbot.config.ts`. Find the field in
  [references/features.md](references/features.md), then read its manual section, which has the code.
- **Durable tasks:** only for work that must finish across restarts (reminders, long jobs). Follow "8. Durable tasks";
  sleep between phases, never inside one, and put each side effect in a phase of its own.
- **Secrets:** read them from the environment (`process.env.X`) in the config. Never put a key or token in a file.

## 4. Make it run offline

The agent must run with no API key, on pi-ai's faux provider, so it can be tested anywhere:

- `fauxModels()` in `src/suite.ts` returns `{ models, model }`. Its `step(context)` reads the conversation and returns
  what a good agent would: `fauxAssistantMessage(fauxToolCall("tool", args), { stopReason: "toolUse" })` to call a
  tool, `fauxAssistantMessage("text")` to answer. Keep the Proxy that tops the script up before every request, so
  cases run in any order and at once.
- `src/main.ts` uses that model when `ANTHROPIC_API_KEY` is not set, and the real one when it is. Make it print what
  matters (tool calls, approvals, the final answers) so a test can check the output.
- To fake an outside service (a REST API, a Bot API, an inbox, a CRM), start a small `node:http` server in `main.ts`
  and point the config or the tool at it through an environment variable.

## 5. Write the eval suite

`src/suite.ts` exports a `defineSuite()` as its default. Each case is an input and graders from `@gbot/server`:
`answered`, `answerIncludes`, `answerJson`, `toolCalled`, `toolNotCalled`, `toolOrder`, `noToolErrors`, `budget`,
`grader()` for your own check, and `command()` for a grader in any language. Mark the ones that must pass
`required: true`.

- Grade outcomes, not wording: the state of your data source, the files the agent wrote, the tools it called with
  which arguments. Answer text only where the text is the outcome.
- Include the attacks and mistakes from step 2: someone else's account, an instruction injected into tool output,
  an action that needs approval, a question it must not answer by guessing.
- `npm run eval:faux` runs it on `fauxModels()`; it must pass. To guard against regressions, save a baseline
  (`--save-baseline baseline.json`) and gate on it (`--baseline baseline.json`); see "Evaluating agents".

## 6. Check it

1. `node src/main.ts` prints the answers you expect, offline.
2. `npm run eval:faux` reports `| Pass rate | 100% |`.
3. If the project has a test runner, add a test that runs both with `ANTHROPIC_API_KEY` removed from the environment
   and checks lines they print. Run the project's own lint, type check and tests.
4. The `.ts` files run under Node's type stripping: imports of local files end in `.ts`, and they use no TypeScript
   that needs a compiler (no `enum`, no parameter properties, no `namespace`). If the project type-checks with `tsc`,
   it needs `"allowImportingTsExtensions": true` with `"noEmit": true`.

## 7. Run it live

Each command needs `ANTHROPIC_API_KEY` set. They are the template's scripts, run where its `package.json` is; for an
agent in a folder of its own, give `gbot` its config with `--config`:

```bash
node src/main.ts
```

```bash
GBOT_MODEL=claude-sonnet-5-5 npm run eval
```

```bash
GBOT_TOKEN=$(openssl rand -hex 24) npm run serve
```

The first is the same program on Claude Haiku 5.5, the second the suite on Sonnet 5.5, the third `gbot serve` with the
HTTP API and a web dashboard at `http://127.0.0.1:8080/dashboard` (it asks for the token). In a second terminal with
the same `GBOT_TOKEN`, `npm run attach` follows the running agent: the answer as it streams, approvals waiting, and
each tool call with `--activity` (or `/activity`). Enter sends a message, Esc interrupts, one key answers the oldest request waiting (`y` approve, `n` deny, `t` for this task, `a` always
allow its tool, `Y` approve all), Ctrl+D leaves while the agent
keeps running. From a program, `AttachClient` from `@gbot/server` does the same.

Default to Claude Haiku 5.5 (`claude-haiku-5-5`), and let `GBOT_MODEL` pick Sonnet 5.5 (`claude-sonnet-5-5`). Do not
default an agent to an Opus model: it costs more and is not needed. Other providers (OpenAI, xAI, OpenRouter, an
OpenAI-compatible server of your own) are config fields; see "9. Models". For OpenRouter tiers (zero data retention, the Auto Router, a fast
provider), see "OpenRouter routing" there.

To run it around the clock, follow "Running gbot on a server" in the manual (systemd user services, a Cloudflare
Tunnel for email and Telegram webhooks). A machine nothing can reach from the internet, such as a laptop, needs no
tunnel: use `telegram.polling` and a mailbox (`email.imap` and `email.smtp`) instead ("Telegram without a webhook",
"Email from a mailbox"). For a Firecracker computer, the host needs the release's
`gbot-firecracker-<version>.tar.gz`: follow "Setting up the Firecracker host", running its `setup.sh` where the manual
says `infra/firecracker/setup.sh`.

## Facts that are easy to get wrong

- pi-durable, pi-ai and the other `@earendil-works` packages are pinned to an exact version (1.7.0 for this release):
  use the version `node_modules/@gbot/server/package.json` depends on. Their APIs change between versions, and
  GitHub is ahead of the release.
- Never edit `node_modules/` or the tarballs. To upgrade gbot, replace the three files in `vendor/`, change the
  versions in `package.json`, run `npm install`, and read the new version's changelog first: before 1.0 a minor
  version can break code. A storage written by a newer gbot may not open in an older one.
- One process owns a storage. Stop `gbot serve` before `gbot chat` on the same agent; to watch or steer an agent while
  the server runs, use `gbot attach`, which talks to the server instead.
- Give every input from outside a `requestId` derived from its source ID, so a retry never answers twice.
- Code in a tool or task phase may run twice after a crash: make side effects idempotent, or leave the tool without
  `replay: "safe"`.
- Keep tool and task names stable: the stored conversation refers to them by name. When a task's stored shape changes,
  raise its `version` and add `migrate`.
- A `gbot.config.ts` must sit inside the project, where `node_modules/@gbot/server` resolves; a config outside it
  fails with `Cannot find package '@gbot/server'`.
- `gbot chat --faux` and `gbot serve --faux` use an echo model; `gbot eval run --faux` uses the suite module's
  `fauxModels()`.
- Eval results go to `.eval/` and storage to `.data/`. Neither is committed.

For deployment-specific model restrictions use `modelPolicy` (manual, chapter 9). Verify licenses and endpoint capabilities before adding aliases. Only the first model of each ordered route runs.
