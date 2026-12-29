<!-- Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0 -->

# Where each feature is

For each thing an agent may need: the section of [PROGRAMMERS_MANUAL.md](PROGRAMMERS_MANUAL.md) that explains it
(search for the heading), and the config fields or exports that do it. The manual's section has working code to copy;
"13. API reference" lists every export with its signature.

## Start here

| Need | Manual section | Config fields or exports |
| --- | --- | --- |
| Install the packages from the release files | Installing a release | `file:vendor/...` dependencies |
| The starter agent: one tool, a config, a program, an eval suite | Starter agent | the skill's `template/` |
| An agent and its tools | 4. Defining an agent, 7. Tools | `defineAgent()` (`@gbot/sdk`), `defineTool()` (pi-durable) |
| Host an agent in your own program, without the server | 5. Hosting an agent | `AgentHost.open()` |
| The config file and `gbot serve` | 6. The gbot server and CLI, The config file | `defineConfig()`, `startGbot()`, `resolveConfig()` |
| The HTTP and WebSocket API | The HTTP and WebSocket API | `http` |
| Watch and steer a running agent | Attaching to a running agent | `gbot attach`, `AttachClient` |
| Separate chats with the agent beside its main conversation (own history, shared memory) | Chats | `GET`/`POST /v1/chats`, `DELETE /v1/chats/:id`, `chat` on messages, `/new`, `/chats` and `/delete` in `gbot attach` |
| The web dashboard | The dashboard | served by `gbot serve` at `/dashboard`; `product: { name, version }` names it after your app |

## Tools, safety and context

| Need | Manual section | Config fields or exports |
| --- | --- | --- |
| A tool the owner must approve | Approvals, Answering more than one call | `requireApproval()` (`alwaysAsk`), `approvals.tools`, `approvals.approvers`, `approvals.alwaysAsk`; answers `approve`, `deny`, `task`, `always` |
| Email to people other than the owner | Emailing other people | `email.send` |
| Shell commands checked by rules and a reviewer model | Auto-review | `review`, `requireReview()` |
| An API token the model never sees | Secrets | `secrets` |
| Sub-agents in the background | Helpers | `helpers` |
| Memory that survives restarts (profile, daily log, notes) | Memory | `memory` |
| Skills the agent loads on demand, or writes itself | Skills | `memory.skills`, `memory.archiveSkillsAfterDays` |
| Long tool outputs and long conversations | Context and compaction | `compaction` |
| A cap on steps or tool calls per turn | Turn limits | `limits` |
| Temperature and max tokens | Sampling settings | the agent's `sampling` |
| Change instructions or model while it runs | Changing an agent while it runs | `host.redefine()`, `PUT /v1/definition` |
| Who changed what | The audit trail | `/v1/audit` |

## Channels, users and schedules

| Need | Manual section | Config fields or exports |
| --- | --- | --- |
| Work on a schedule, every N messages, or reminders the agent sets itself | Routines | `routines` |
| Durable work that survives restarts | 8. Durable tasks | the agent's `tasks`, `host.startTask()` |
| Email in and out (SendGrid) | Email | `email` |
| Email from the agent's own mailbox (IMAP and SMTP, no webhook or tunnel) | Email from a mailbox | `email.imap`, `email.smtp` |
| Telegram | Telegram | `telegram` |
| Telegram without a webhook or tunnel (polling) | Telegram without a webhook | `telegram.polling` |
| Reach the server from the internet | Reaching the server from the internet: Cloudflare Tunnel | `http.publicUrl` |
| Several people with roles and their own conversations | Users and roles, Users at run time | `users`, `roles`, `computerPerUser` |
| Delete a user's data | Erasure and retention | `retention` |
| Several agents on one server | Several agents on one server | `agents` |
| Postgres instead of SQLite | Postgres storage | `postgres` |
| Cost, budgets and OpenTelemetry | Telemetry, cost and budgets | `budget`, `telemetry`, `honeycomb()` |
| Run it around the clock | Running gbot on a server | systemd user services |

## MCP and models

For approved aliases and capability checks see chapter 9, Model policy (`modelPolicy`).

| Need | Manual section | Config fields or exports |
| --- | --- | --- |
| MCP servers over HTTP or stdio | MCP servers | `mcp` |
| MCP with OAuth sign-in per user | OAuth sign-in | `mcp.<name>.oauth`, `http.publicUrl` (optional: without it sign-ins come back to `localhost`) |
| MCP servers the owner adds, reloads and switches off while the agent runs (API, dashboard, `gbot attach` `/mcp`) | Adding servers while the agent runs, Managing servers while the agent runs | `manageMcp: true` |
| An MCP server inside the agent's computer | On the agent's machine | `mcp` |
| OpenAI, Grok, OpenRouter or your own server | 9. Models, Model providers | `model` |
| OpenRouter tiers: zero data retention, Auto Router, provider sort, fallbacks | 9. Models, OpenRouter routing | `providers.<name>.openrouter` |
| A different model for compaction, review or helpers | A model per job | `compaction.model`, `review.model`, `helpers` |

## The agent's computer

A local directory works everywhere; a Firecracker microVM needs Linux x86_64 with KVM, prepared with the release's
`gbot-firecracker` files as in "Setting up the Firecracker host".

| Need | Manual section | Config fields or exports |
| --- | --- | --- |
| Shell and files on a machine of its own | 10. The agent's computer, The microVM computer | `computer`, `localComputer()`, `firecrackerComputer()` (`@gbot/computer`) |
| A stand-in VM for tests | 11. Testing agents | `testVm()`, `fakeDesktop()`, `fakeBrowser()` |
| Screen, mouse and keyboard | Computer use, The desktop image | `firecrackerComputer({ image: "desktop" })` |
| A browser | Browser use | |
| Watch the agent's screen | Watching the agent's screen | `view`, `gbot view` |
| Firecracker under its jailer | Running Firecracker under its jailer | `firecrackerComputer({ jailer: true })` |

## Evaluation and training

| Need | Manual section | Config fields or exports |
| --- | --- | --- |
| An eval suite: graders, a grader in any language, pass@k | Evaluating agents | `defineSuite()`, `gbot eval run` |
| A baseline gate and model variants | Evaluating agents (Baselines and variants) | `--save-baseline`, `--baseline`, `gbot eval compare` |
| A clean machine per sample | Evaluating agents (Clean computers) | the suite's `machine` |
| An LLM judge with a rubric | Evaluating agents | `judge()` |
| Kills at random points, to prove durability | Evaluating agents | `runChaos()` |
| Ratings from users as rewards | Feedback and online evaluation | `feedback` |
| Rollouts and training data | Exporting rollouts, Training an open-weights model | `gbot export rollouts`, `exportRollouts()` |
| A NeMo Gym agent endpoint | NeMo Gym endpoint | `gym` |
