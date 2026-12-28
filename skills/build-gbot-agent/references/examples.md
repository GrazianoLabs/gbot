# Which example to follow

Every example under `examples/` runs offline (`node src/main.ts` in its folder) and is tested in
`test/examples.test.ts`. Read the ones that match what the agent needs, and copy their patterns. The full list, with
what each prints, is `examples/README.md`; the manual section named in the last column explains the feature.

## Start here

| Need | Example | Manual section |
| --- | --- | --- |
| The smallest agent, hosted in your own program | `hello-agent` | 4. Defining an agent, 5. Hosting an agent |
| A tool of your own | `custom-tool` | 7. Tools |
| A config file and `gbot serve` with the HTTP API | `http-api` | 6. The gbot server and CLI |
| An agent module for `gbot chat` | `cli-chat` | 6. The gbot server and CLI |
| Watching and steering a running server's agent (`gbot attach`, `AttachClient`) | `attach-agent` | Attaching to a running agent |
| Separate chats beside the main conversation (`/v1/chats`, `chat` on messages, `DELETE /v1/chats/:id`) | `chats-agent` | Chats |
| Everything together: MCP data source, users, approvals, a skill, an eval suite with attacks and a baseline | `subscriber-care` | A CRM over MCP: subscriber care |

## Tools, safety and context

| Need | Example | Manual section |
| --- | --- | --- |
| A tool the owner must approve | `approval-agent` | Approvals |
| Sending email to people other than the owner | `outreach-agent` | Emailing other people |
| Shell commands checked by rules and a reviewer model | `reviewed-shell` | Auto-review |
| An API token the model never sees | `secrets-agent` | Secrets |
| Sub-agents in the background | `helpers-agent` | Helpers |
| Memory that survives restarts (profile, daily log, notes) | `memory-agent` | Memory |
| Skills the agent loads on demand | `skills-agent` | Skills |
| Long tool outputs and long conversations | `context-agent` | Context and compaction |
| A cap on steps or tool calls per turn | `turn-limits` | Turn limits |
| Temperature and max tokens | `sampling` | Sampling settings |

## Channels, users and schedules

| Need | Example | Manual section |
| --- | --- | --- |
| Work on a schedule, or reminders the agent sets itself | `routines` | Routines |
| Durable work that survives restarts | `durable-reminder`, `crash-recovery` | 8. Durable tasks |
| Email in and out (SendGrid) | `email-agent` | Email |
| Email from the agent's own mailbox (IMAP and SMTP, no webhook) | `mailbox-agent` | Email from a mailbox |
| Telegram | `telegram-agent` | Telegram |
| Telegram without a webhook or tunnel (polling) | `telegram-polling` | Telegram without a webhook |
| Several people with roles and their own conversations | `users-agent`, `runtime-users` | Users and roles, Users at run time |
| Deleting a user's data | `erase-user` | Erasure and retention |
| Several agents on one server | `multi-agent` | Several agents on one server |
| Postgres instead of SQLite | `postgres-agent` | Postgres storage |
| Cost, budgets and OpenTelemetry | `telemetry` | Telemetry, cost and budgets |
| Changing instructions or model while it runs | `live-definition` | Changing an agent while it runs |

## MCP and models

| Need | Example | Manual section |
| --- | --- | --- |
| MCP servers over HTTP or stdio | `mcp-agent` | MCP servers |
| MCP with OAuth sign-in per user | `mcp-oauth` | OAuth sign-in |
| MCP servers the owner adds, reloads and switches off while the agent runs (`manageMcp`) | `mcp-manage` | Adding servers while the agent runs, Managing servers while the agent runs |
| An MCP server inside the agent's computer | `vm-mcp` | On the agent's machine |
| Model policy, OpenAI, Grok, OpenRouter or your own server | `providers-agent` | 9. Models |
| OpenRouter tiers: zero data retention, Auto Router, `:nitro` | `openrouter-routing` | 9. Models, OpenRouter routing |

## The agent's computer

A local directory works everywhere; a Firecracker microVM (`GBOT_FC=1`) needs Linux x86_64 with KVM, prepared as in
the manual's "On a new machine".

| Need | Example | Manual section |
| --- | --- | --- |
| Shell and files on a machine of its own | `vm-computer`, `coding-agent` | 10. The agent's computer |
| A computer per user | `user-computers` | Users and roles |
| Screen, mouse and keyboard | `computer-use` | Computer use |
| A browser | `browser-use` | Browser use |
| Real agents doing open-ended work, checked by the program | `bugfix-agent`, `research-agent`, `signup-agent` | Real agents on the VM |

## Evaluation and training

| Need | Example | Manual section |
| --- | --- | --- |
| A first eval suite: graders, a Python grader, pass@k | `eval-basics` | Evaluating agents |
| A clean machine per sample | `eval-vm` | Evaluating agents (Clean computers) |
| A simulated world with a fake clock, for routines and email | `eval-world`, `live-agent-evals` | Evaluating agents |
| An LLM judge with a rubric | `eval-judge` | Evaluating agents |
| A baseline gate and model variants | `eval-compare` | Evaluating agents (Baselines and variants) |
| Kills at random points, to prove durability | `eval-chaos` | Evaluating agents |
| Ratings from users as rewards | `feedback-agent` | Feedback and online evaluation |
| Rollouts and training data | `rollout-export`, `training-export`, `gym-endpoint` | Exporting rollouts, Training an open-weights model |
