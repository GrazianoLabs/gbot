# gbot examples

Each example is a small program you can run. Without `ANTHROPIC_API_KEY` they use pi-ai's faux provider with a
scripted model, so they run offline and in CI. With the key set, the model-backed ones call Claude. Offline, every
example runs on Linux or macOS; the `GBOT_FC=1` paths need a Linux x86_64 host with KVM.

The three **real agents** (`bugfix-agent`, `research-agent`, `signup-agent`) are the place to start for what gbot is
for: Claude does an open-ended task on its own Firecracker microVM, and the program then checks the outcome itself
instead of trusting the agent's answer. They use Claude Haiku 5.5 unless `GBOT_MODEL` names another. Run them on a
prepared host:

```bash
export ANTHROPIC_API_KEY=sk-...
GBOT_FC=1 pnpm --filter @gbot/example-bugfix-agent start
GBOT_FC=1 pnpm --filter @gbot/example-research-agent start
GBOT_FC=1 GBOT_FC_JAILER=1 pnpm --filter @gbot/example-signup-agent start   # prints a link to watch it
```

| Example | Shows | Run |
| --- | --- | --- |
| [hello-agent](hello-agent/src/main.ts) | Define an agent, persist it in SQLite, ask idempotently by request ID | `pnpm --filter @gbot/example-hello-agent start` |
| [custom-tool](custom-tool/src/main.ts) | Give an agent its own tool; replay-safe tools | `pnpm --filter @gbot/example-custom-tool start` |
| [durable-reminder](durable-reminder/src/main.ts) | A durable task that sleeps, survives a server restart, and wakes on time | `pnpm --filter @gbot/example-durable-reminder start` |
| [crash-recovery](crash-recovery/src/main.ts) | Kill the server with SIGKILL mid-tool-call; a new server finishes the run | `pnpm --filter @gbot/example-crash-recovery start` |
| [vm-computer](vm-computer/src/main.ts) | Give an agent a machine of its own, saved and restored between two questions: a Firecracker microVM with `GBOT_FC=1` on a prepared host (add `GBOT_FC_IMAGE=desktop` for the desktop image, `GBOT_FC_JAILER=1` to run it under the jailer), else `testVm()` | `pnpm --filter @gbot/example-vm-computer start` |
| [computer-use](computer-use/src/main.ts) | Let Claude see a screen and use the mouse and keyboard: `computerUse()` on a fake desktop offline, or Chrome on the desktop image with `GBOT_FC=1` and `ANTHROPIC_API_KEY` | `pnpm --filter @gbot/example-computer-use start` |
| [browser-use](browser-use/src/main.ts) | Let Claude browse with its browser use tools: `browserUse()` reads pages as accessibility trees and clicks and fills forms by element reference, on `fakeBrowser()` offline, or with `ANTHROPIC_API_KEY` the desktop image's Chrome (`GBOT_FC=1`) or any Chrome (`GBOT_CDP`) | `pnpm --filter @gbot/example-browser-use start` |
| [live-view](live-view/src/main.ts) | Watch the agent's screen in a browser with `startViewServer()` (or `gbot view`): view only by default, enforced by the server; a fake desktop offline, the desktop VM with `GBOT_FC=1` | `pnpm --filter @gbot/example-live-view start` |
| [coding-agent](coding-agent/src/main.ts) | A coding agent that writes a module and its test, runs `node --test` and commits with git on its machine, then picks the repository up again after the machine was saved and restored; a Firecracker microVM with the tools image with `GBOT_FC=1`, else `testVm()` | `pnpm --filter @gbot/example-coding-agent start` |
| [desktop-agent](desktop-agent/src/main.ts) | Everything through milestone 3 on one machine: shell and files, browser use and computer use on one Chrome, the live view, and snapshot on idle; the desktop VM with `GBOT_FC=1` (`GBOT_FC_JAILER=1` for the jailer), else `testVm()`, `fakeDesktop()` and `fakeBrowser()` | `pnpm --filter @gbot/example-desktop-agent start` |
| [bugfix-agent](bugfix-agent/src/main.ts) | **A real agent.** Claude gets a project with a failing test on its microVM, finds the bug, fixes it, runs the tests and commits; the program then checks the tests, the work tree and the commit itself. Live with `GBOT_FC=1` and `ANTHROPIC_API_KEY` | `pnpm --filter @gbot/example-bugfix-agent start` |
| [research-agent](research-agent/src/main.ts) | **A real agent.** Claude browses GitHub with browser use on the desktop VM's Chrome (allowlisted to github.com) and writes a report on the VM; the program checks the version in it against GitHub's API. Live with `GBOT_FC=1` and `ANTHROPIC_API_KEY` | `pnpm --filter @gbot/example-research-agent start` |
| [signup-agent](signup-agent/src/main.ts) | **A real agent.** Claude uses only computer use (screenshots, mouse, keyboard) to open Chrome and fill in a sign-up form on a site served inside the VM, while the live view shows it; the program checks the site's request log. Live with `GBOT_FC=1` and `ANTHROPIC_API_KEY` | `pnpm --filter @gbot/example-signup-agent start` |
| [http-api](http-api/src/main.ts) | The gbot server from a `gbot.config.ts`: the HTTP and WebSocket API, a retry the router drops, and three quick messages it batches into one answer; `pnpm --filter @gbot/example-http-api serve` (or `serve:faux`) runs the same config with `gbot serve` | `pnpm --filter @gbot/example-http-api start` |
| [routines](routines/src/main.ts) | Routines on a clock the program moves: a weekday briefing from the config, a reminder the agent schedules with its `schedule` tool, both reaching the user through `send_to_user`; after two days of downtime only the latest missed briefing runs | `pnpm --filter @gbot/example-routines start` |
| [email-agent](email-agent/src/main.ts) | The email channel offline: the program plays SendGrid and the owner, posts emails to the Inbound Parse webhook, and prints the threaded reply; a retry, a stranger and a forged From are dropped. `gbot.config.ts` runs it for real with `pnpm --filter @gbot/example-email-agent serve` | `pnpm --filter @gbot/example-email-agent start` |
| [telegram-agent](telegram-agent/src/main.ts) | The Telegram channel offline: the program plays the Bot API and the owner, posts updates to the webhook, and prints the reply in the chat; a repeated update, a stranger and an update without the secret are dropped. `gbot.config.ts` runs it for real with `pnpm --filter @gbot/example-telegram-agent serve` | `pnpm --filter @gbot/example-telegram-agent start` |
| [multi-agent](multi-agent/src/main.ts) | One server hosting two agents: each answers under `/v1/agents/<name>/`, and one Inbound Parse URL sends each email to the agent it was addressed to. `gbot.config.ts` runs them for real with `pnpm --filter @gbot/example-multi-agent serve` | `pnpm --filter @gbot/example-multi-agent start` |
| [approval-agent](approval-agent/src/main.ts) | Approval gates: `publish_post` is marked with `requireApproval()`, so each call waits for the owner. The first request goes to Telegram with Approve and Deny buttons and is approved with a tap; the second is denied through `POST /v1/approvals/<code>`, and the agent is told. `gbot.config.ts` runs it for real | `pnpm --filter @gbot/example-approval-agent start` |
| [outreach-agent](outreach-agent/src/main.ts) | The `send_email` tool (`email.send` in the config): an email to an allowlisted domain goes out at once, copying the owner; one to anyone else waits until the owner replies "yes" to the approval request; a recipient's reply reaches the agent marked as untrusted, the owner is told, and a stranger is dropped. `gbot.config.ts` runs it for real | `pnpm --filter @gbot/example-outreach-agent start` |
| [memory-agent](memory-agent/src/main.ts) | Layered memory across a restart: the agent saves a core profile, logs the day and keeps a note; on the same storage the next run's prompt holds the profile and the log, `memory_search` finds the note with SQLite full-text search, and `skill_load` loads a skill from `./skills` | `pnpm --filter @gbot/example-memory-agent start` |
| [context-agent](context-agent/src/main.ts) | Context management: a 27 KB log is offloaded to a file, so the model sees its start and end and finds the error with `output_read`; a long conversation passes the compaction threshold, older turns are summarized by a separate summary model, the latest stay word for word, and storage keeps the full history | `pnpm --filter @gbot/example-context-agent start` |
| [mcp-agent](mcp-agent/src/main.ts) | MCP tools: a recipes MCP server over Streamable HTTP with a bearer token, and the same server on the host over stdio; the agent gets `mcp__<server>__<tool>` tools, their output marked untrusted, and the write tool waits for the owner's approval. `gbot.config.ts` also adds GitHub's remote server, read-only, when `GITHUB_TOKEN` is set | `pnpm --filter @gbot/example-mcp-agent start` |
| [rollout-export](rollout-export/src/main.ts) | NeMo Gym rollout export: two turns, one by email, become Responses-shaped JSONL lines with the prompt, tools, history and trajectory; a second export drops the email's body. `gbot export` does the same from the command line | `pnpm --filter @gbot/example-rollout-export start` |
| [telemetry](telemetry/src/main.ts) | Telemetry, cost and a daily budget: spans go to an OTLP collector the program plays (Honeycomb in a real config), `GET /metrics` serves Prometheus metrics and `GET /v1/usage` the day's spending; once the budget is used up a background message is refused while the owner still gets an answer | `pnpm --filter @gbot/example-telemetry start` |
| [reviewed-shell](reviewed-shell/src/main.ts) | Shell-command auto-review: of five `bash` commands, `ls` passes a read-only rule, `cat .env` is denied by a rule, the reviewer allows a `touch` and denies a force-push, and asks the owner about `rm -rf`, who approves it through the API. Offline the reviewer is scripted; with `ANTHROPIC_API_KEY` Claude Haiku 5.5 reviews | `pnpm --filter @gbot/example-reviewed-shell start` |
| [cli-chat](cli-chat/src/agent.ts) | An agent module for the `gbot chat` CLI | `pnpm --filter @gbot/example-cli-chat start` (or `start:faux` offline) |

`test/examples.test.ts` runs every example in CI (cli-chat and `gbot serve` with `--faux`) and checks its output, so
an example that stops working fails the build. The Firecracker paths (`GBOT_FC=1`) need a host prepared as in
[Setting up the Firecracker host](../docs/PROGRAMMERS_MANUAL.md#setting-up-the-firecracker-host). When you add an example, add a row here, a case there, and a section in the
[Programmer's Manual](../docs/PROGRAMMERS_MANUAL.md).
