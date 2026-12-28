---
name: build-gbot-agent
description: Build a new agent on gbot, the TypeScript server for durable, always-on agents. Use when the user wants to create, scaffold, test, evaluate or deploy an agent with gbot (defineAgent, gbot.config.ts, gbot serve, gbot chat, gbot attach, gbot eval), or add tools, approvals, memory, routines, MCP servers, users, channels (HTTP, email, Telegram) or a Firecracker computer to one.
---

# Build an agent on gbot

gbot hosts agents as durable workflows: every model turn, tool call and piece of state is committed before anything
is shown, so a killed process picks up where it stopped. An agent is a TypeScript module made with `defineAgent()`;
a `gbot.config.ts` next to it says how the server runs it (model, storage, computer, channels, users, approvals, MCP,
routines). You build one as a package in a gbot checkout, prove it offline on a scripted model, grade it with an eval
suite, then run it live.

Work through the steps in order. Each one ends with something that runs.

## 1. Get oriented

1. Check you are in a gbot checkout: `packages/sdk`, `packages/server` and `examples/` exist at the repo root. If not,
   ask the user where their checkout is, or to clone the gbot repository and start Claude Code there. Agents must live
   in a workspace package under `examples/` (pnpm-workspace.yaml lists `packages/*` and `examples/*`); a
   `gbot.config.ts` anywhere else fails with `Cannot find package '@gbot/server'`.
2. Read `CLAUDE.md`: it holds the repo's rules, and they apply to the user's agent too.
3. Read these parts of `docs/PROGRAMMERS_MANUAL.md` (search for the headings; the file is long, so do not read all
   of it): "3. Concepts", "4. Defining an agent", "The config file" (its field table), "7. Tools" with "Approvals",
   "12. Durability rules", and "Evaluating agents". Read other sections when a step needs them.
4. Pick the two or three examples closest to what the user wants from [references/examples.md](references/examples.md)
   and read their `src/agent.ts`, `gbot.config.ts`, `src/main.ts` and `src/suite.ts`. Copy their patterns rather than
   inventing new ones.

## 2. Get the specifics

Before writing code, make sure you know these six things. Ask the user for whatever is missing, in one message:

1. **Purpose:** what the agent does and what a good outcome looks like.
2. **Users:** who talks to it, their roles (`owner`, `member`, `guest`), and their channels (HTTP, email, Telegram).
3. **Tools and data:** the tools it needs, the MCP servers it connects to, and whether it needs a computer (a local
   directory, or a Firecracker microVM, which needs Linux with KVM).
4. **Approvals:** which actions must wait for the owner: sending email, publishing, paying, changing records.
5. **Routines:** anything it does on a schedule.
6. **Success:** the eval cases that show it works, including the attacks or mistakes it must refuse.

Then say in a few lines what you will build and which examples you are following.

## 3. Scaffold the package

Copy the template in this skill's folder ([template/](template/)) to `examples/<name>/` and rename `my-agent`
everywhere (package name `@gbot/example-<name>`, the agent's `name`, the suite's `name`, the temp directory prefix in
`main.ts`). It is a small working agent with one tool:

| File | What it is |
| --- | --- |
| `package.json` | Scripts `start`, `serve`, `eval`, `eval:faux`; dependencies pinned like the other examples |
| `src/agent.ts` | `defineAgent()` with its tools and instructions |
| `gbot.config.ts` | `defineConfig()`: how `gbot serve` runs the agent for real |
| `src/suite.ts` | `defineSuite()` with the eval cases, and `fauxModels()`, the scripted offline model |
| `src/main.ts` | Starts the server from the config on a temporary storage, asks over the HTTP API, prints the answers |

Run `pnpm install` at the repo root so the new package is linked, then `node src/main.ts` in the package. It must
print answers before you change anything.

Grow it one piece at a time, running `node src/main.ts` after each:

- **Tools:** `defineTool()` from `@earendil-works/pi-durable`, parameters as `Type.Object(...)` from `typebox`. Mark
  reads and idempotent writes `replay: "safe"`; leave it off for side effects (sending, charging, deleting), so a crash
  mid-call tells the model instead of repeating the call. Throw errors that tell the model what to do next.
- **Approvals:** wrap a tool in `requireApproval()` from `@gbot/sdk`, or gate an extension's or MCP server's tool by
  name with `approvals: { tools: [...] }` in the config. Offline, approve or deny through `POST /v1/approvals/<code>`
  as `examples/approval-agent` does. Without a server, a gated tool refuses every call.
- **Config features:** memory and skills, routines, email, Telegram, users and roles, MCP servers, secrets, budgets,
  turn limits and the computer are all fields of `gbot.config.ts`. Find the field in the manual's config table, then
  follow the example that uses it.
- **Durable tasks:** only for work that must finish across restarts (reminders, long jobs). Follow "8. Durable tasks";
  sleep between phases, never inside one, and put each side effect in a phase of its own.
- **Secrets:** read them from the environment (`process.env.X`) in the config. Never put a key or token in a file.

## 4. Make it run offline

Every agent must run with no API key, on pi-ai's faux provider, because `pnpm check` runs it in CI:

- `fauxModels()` in `src/suite.ts` returns `{ models, model }`. Its `step(context)` reads the conversation and returns
  what a good agent would: `fauxAssistantMessage(fauxToolCall("tool", args), { stopReason: "toolUse" })` to call a
  tool, `fauxAssistantMessage("text")` to answer. Keep the Proxy that tops the script up before every request, so
  cases run in any order and at once.
- `src/main.ts` uses that model when `ANTHROPIC_API_KEY` is not set, and the real one when it is. Make it print what
  matters (tool calls, approvals, the final answers) so a test can check the output.
- To fake an outside service (a Bot API, an inbox, a CRM), start a small `node:http` server in `main.ts` and point the
  config at it, as `examples/approval-agent` (Telegram) and `examples/subscriber-care` (a CRM over MCP) do.

## 5. Write the eval suite

`src/suite.ts` exports a `defineSuite()` as its default. Each case is an input and graders from `@gbot/server`:
`answered`, `answerIncludes`, `answerJson`, `toolCalled`, `toolNotCalled`, `toolOrder`, `noToolErrors`, `budget`,
`grader()` for your own check, and `command()` for a grader in any language. Mark the ones that must pass
`required: true`.

- Grade outcomes, not wording: the state of your data source, the files the agent wrote, the tools it called with
  which arguments. Answer text only where the text is the outcome.
- Include the attacks and mistakes from step 2: someone else's account, an instruction injected into tool output,
  an action that needs approval, a question it must not answer by guessing.
- `pnpm eval:faux` runs it on `fauxModels()`; it must pass. To guard against regressions, save a baseline
  (`--save-baseline baseline.json`) and gate on it (`--baseline baseline.json`), as `examples/subscriber-care` does.

## 6. Register it and check

Following `CLAUDE.md`:

1. Add a row to `examples/README.md`: the link to `src/main.ts`, what it shows, and its run command
   (`pnpm --filter @gbot/example-<name> start`).
2. Add a case to `test/examples.test.ts` that runs it with `example("<name>")` and checks lines it prints. Tests always
   run offline: the helper removes `ANTHROPIC_API_KEY`.
3. If you changed gbot itself (anything under `packages/`), update `docs/PROGRAMMERS_MANUAL.md` in the same change.
4. Run `pnpm check` at the repo root (biome, tsc, vitest). Fix what fails, then re-run only the failing tests
   (`pnpm vitest run test/examples.test.ts -t "<name>"`) until they pass. `pnpm lint --write` fixes formatting.

## 7. Run it live

With `ANTHROPIC_API_KEY` set:

```bash
node src/main.ts                          # the same program, now on Claude Haiku 5.5
GBOT_MODEL=claude-sonnet-5-5 pnpm eval    # the suite on Sonnet 5.5
pnpm serve                                # gbot serve with gbot.config.ts, the HTTP API on 127.0.0.1:8080
pnpm attach                               # in a second terminal: watch it work and steer it (same GBOT_TOKEN)
```

`gbot attach` follows the running agent in the terminal: the answer as it streams, approvals waiting, and each tool
call and its result with `--activity` (or `/activity`). Enter sends a message (it joins the running turn), Esc interrupts, one key answers the oldest request waiting (`y` approve, `n` deny, `t` for this task, `a` always
allow its tool, `Y` approve all), `/new` starts a separate chat (its own history, shared memory), `/chats` switches chats and `/delete` deletes one, Ctrl+D leaves while the agent keeps running. From a program or a test, `AttachClient` from `@gbot/server` does
the same; see "Attaching to a running agent" in the manual and `examples/attach-agent`.

`gbot serve` also serves a web dashboard at `/dashboard` on the same port (it asks for the token): chat, approvals,
routines, skills, memory and spending; `product: { name, version }` in the config shows your app's name there instead of gbot. An agent that schedules its own routines and writes, improves and deletes its
own skills uses `skill_save`, `skill_edit` and `skill_delete` (every version kept), a `review` routine with
`everyTurns` and a nightly `learn` routine, and `memory.archiveSkillsAfterDays` to archive skills left unused unless
the owner pins them; see "Routines" and "Memory" in the manual.

Default to Claude Haiku 5.5 (`claude-haiku-5-5`), and let `GBOT_MODEL` pick Sonnet 5.5 (`claude-sonnet-5-5`). Do
not default an agent or example to an Opus model: it costs more and is not needed. Other providers (OpenAI, xAI,
OpenRouter, an OpenAI-compatible server of your own) are config fields; see "9. Models" in the manual. For OpenRouter tiers (zero data retention, the Auto Router, a fast
provider), see "OpenRouter routing" there.

To run it around the clock, follow "Running gbot on a server" in the manual (systemd user services, a Cloudflare
Tunnel for email and Telegram webhooks). A machine nothing can reach from the internet, such as a laptop, needs no
tunnel: use `telegram.polling` and a mailbox (`email.imap` and `email.smtp`) instead ("Telegram without a webhook",
"Email from a mailbox"). For a Firecracker computer, follow "On a new machine" on a Linux host with
KVM and run with `GBOT_FC=1`.

## Facts that are easy to get wrong

- pi-durable and pi-ai are pinned to an exact version (see the template's `package.json` and the other examples').
  Use the same version, and check their APIs in the README and `.d.ts` files under `node_modules/@earendil-works/`, not on GitHub, which is ahead of
  the release (1.7.0 today). Tool parameters are any JSON Schema; the examples build them with `typebox`, and
  `@earendil-works/pi-schema` works too.
- Source runs directly under Node 22 type stripping: import local files with `.ts` extensions, and use no TypeScript
  syntax that needs a compiler (no `enum`, no parameter properties, no `namespace`). There is no build step.
- One process owns a storage. Stop `gbot serve` before `gbot chat` on the same agent; to watch or steer an agent while
  the server runs, use `gbot attach`, which talks to the server instead.
- Give every input from outside a `requestId` derived from its source ID, so a retry never answers twice.
- Code in a tool or task phase may run twice after a crash: make side effects idempotent, or leave the tool without
  `replay: "safe"`.
- Keep tool and task names stable: the stored conversation refers to them by name. When a task's stored shape changes,
  raise its `version` and add `migrate`.
- `gbot chat --faux` and `gbot serve --faux` use an echo model; `gbot eval run --faux` uses the suite module's
  `fauxModels()`.
- Eval results go to `.eval/` in the package, and storage to `.data/`. Neither is committed.

For deployment-specific model restrictions use `modelPolicy` (manual, chapter 9). Verify licenses and endpoint capabilities before adding aliases. Order the approved aliases by preference. Set modelPolicy.routines for named config schedules. Failover requires confirmed capacity or connection failure before output.
