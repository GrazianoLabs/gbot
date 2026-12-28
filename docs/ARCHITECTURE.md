# gbot architecture

gbot is a TypeScript server that runs agents as durable workflows on pi-durable. It owns the database, context,
memory, messaging, scheduling and tool calls, and gives each agent its own sandboxed computer. An agent can serve
several people with different roles, run on any of several model providers, and use MCP servers, including ones that
run inside its computer.

The living version of this design, with diagrams, is the
[gbot architecture and scaffold plan](https://claude.ai/artifact/SA4JwM32cY9R2hpv95mtUJ). This file is the in-repo
summary. How to use what exists today is in the [Programmer's Manual](PROGRAMMERS_MANUAL.md).

## Decisions

| Question | Decision |
| --- | --- |
| Language | TypeScript, using pi-durable directly |
| Model providers | Anthropic, OpenAI, xAI (Grok) and OpenRouter registered by default, plus OpenAI-compatible servers (vLLM, Ollama, llama.cpp) for open-weights models, tested live on a self-hosted GPU server; other pi-ai providers load with a warning. Anthropic only until milestone 8; Grok replaced Gemini as the tested third provider on 2026-11-04 |
| Users | One owner until milestone 8; now `users` with roles (owner, member, guest), a conversation per user, a Linux account or a VM per user, per-user tokens, budgets and approvers |
| MCP | gbot is the client. Servers remote (Streamable HTTP), on the host or inside the agent's VM (stdio over SSH); OAuth 2.1 sign-in per user with dynamic client registration |
| Channels | HTTP first, then email (SendGrid: Mail Send API out, Inbound Parse webhook in) and Telegram (webhooks, secret-token header) |
| Agent's computer | Firecracker microVMs from day one (Linux host with KVM) |
| Host | Any Linux x86_64 machine with KVM, prepared by `infra/firecracker/setup.sh`; gbot server and microVM on one machine. The development host is `nucbox` on Marco's LAN (13th-gen Intel i7 with VT-x, 16 cores, 31 GB RAM) |
| Tenancy | One or several agents per gbot server (`agents: [...]`, decided 2026-11-02), each with its own storage |
| Docs | Programmer's Manual and runnable examples, updated with every change |

## System model

The model follows Lee Robinson's Stanford CS146S lecture
[How always-on agents work](https://www.youtube.com/watch?v=L1OBRtfPS34):

- **Agent:** a definition (model, instructions, tools, routines). The config may run it on another provider and give
  its background jobs (helpers, compaction, auto-review, the feedback judge) models of their own. gbot stores its choices per conversation in
  pi-durable's `pi.agent` document and installs its code as extensions in the registry. Helpers are subagents in child
  conversations.
- **gbot server:** one or more agents, each on its own pi-durable Harness, plus the router, channels, scheduler, memory and context
  management around it. All state lives here, so any trigger can wake the agent from cold.
- **Agent's computer:** a Firecracker microVM behind pi-durable's `ExecutionEnv`, with files, a shell, Chrome and
  virtual desktops. Tools call `exec` and file operations on it. It keeps no agent state, so it is snapshotted and shut
  down when idle and can be rebuilt at any time. The user can open a live view and take control. Each user works as a
  Linux account of their own on it, or on a VM of their own; MCP servers can run on it too.

From the lecture transcript, details the server must get right:

- **Router priorities:** the owner's message steers the running loop; group chats, threads and routines queue behind
  it; three or four quick messages batch into one turn; a heuristic decides whether to notify the user.
- **Client protocol:** acknowledge a message at once, push change signals, let clients fetch the latest state, dedup
  retries. The only client-facing tool is `send_to_user`; clients render it richly (sign-in, payments, draft
  approvals, reactions).
- **Cheapest option first:** conversation, plugin or API, web search, browser, full desktop, and only then the user.
  On a page: accessibility tree, then HTML, then screenshot, then pixel clicks.
- **Helpers:** the main agent stays sparse and delegates to sub-agents, each its own durable workflow, which it can
  check on, message, or stop.
- **Prompt cache:** a cache miss is a bug. Static tools and system prompt, hashed sections in a fixed order, cache
  warming while the user types, compaction while the cache is warm.
- **Memory layers:** core facts in every prompt, dated logs, scratchpad notes that expire in 30 to 60 minutes, and
  searchable files. Skills are Markdown; routines are cron prompts.
- **Security:** a separate model auto-reviews shell commands; untrusted input is data, never an instruction;
  irreversible actions need approval; secrets stay out of the conversation.

## Server subsystems

| Subsystem | What it does | Built on | Status |
| --- | --- | --- | --- |
| Durable runtime | Commits, entries, documents, phased tasks, durable sleep, child tasks, restart limits, recovery on open | pi-durable `Harness`, `defineTask`, `defineDoc` | Built (M2) |
| Store | One Harness and one SQLite file or Postgres schema per agent | pi-durable SQLite storage | SQLite built (M2); Postgres built (M6) |
| Agent loop | Generation and tool tasks; submissions with `requestId` dedup; inbox queue while busy | pi-durable built-in tasks, pi-ai models | Built (M2) |
| Router | Dedups inbound events, batches rapid messages into one turn, lets the owner steer, queues background events behind | gbot `Router` feeding `submit()` | Built (M4) |
| Messaging | Channel adapters in and out; the agent's only user-facing tool is `send_to_user`; replies are durable deliveries, retried across restarts | HTTP and WebSocket, SendGrid email, Telegram webhooks | Built (M4) |
| Scheduling | Cron routines and one-off reminders as sleeping tasks; the agent's `schedule` tool; catch-up for missed runs | `sleepUntil` tasks, `croner` | Built (M4) |
| Context manager | Stable, ordered prompt sections; tool output over 8 KB offloaded to files and read back with `output_read`; background compaction at 70% of the window, Haiku summary, last 10 turns kept word for word | pi-durable sections, `CompactionTask` `beforeCompact` and `ToolTask` `afterTool` hooks, compaction settings | Built (M5) |
| Memory | Core profile in every prompt, dated logs, scratchpad, searchable notes, Markdown skills (single files, or folders with a `SKILL.md` and bundled files as in Claude Code) | `defineDoc` session documents, prompt sections, an in-memory SQLite FTS5 index rebuilt at start, skill files | Built (M5) |
| Tool gateway | Approval gates for irreversible actions, shell-command reviewer, secrets kept out of context | `wrapTool` wrappers (replay-safe, waiting on a session document), `beforeTool` / `afterTool` hooks | Approval gates built (M5); reviewer and secrets built (M6) |
| Computer manager | Boots, snapshots and restores the agent's Firecracker microVM, optionally under the jailer; live view | Firecracker and its jailer, pi-env `RemoteExecutionEnv` over SSH | Built (M3) |
| Helpers | Sub-agents the agent starts with one `helper` tool: named profiles plus `general` on Haiku, background with reports back or `wait: true`, one level deep, at most 3 working, a token budget per message, listed in the API and exported as linked rollouts | pi-durable task-owned child conversations under a background anchor task, reporter tasks, a `gbot.helpers` document, a `GenerationTask` `afterResponse` hook | Built (M6) |
| Telemetry | Spans and metrics for turns, model requests, API requests, routines, deliveries and the computer; cost per agent and day; a daily budget that stops background work | pi-telemetry contract, gbot's own OTLP/HTTP JSON exporter (Honeycomb), Prometheus text on `/metrics`, a `gbot.usage` session document | Built (M6) |
| Users | Users with roles and per-role or per-user tool policies; a durable conversation per user (the first owner keeps the root, where routines run); channels and API tokens routed by user; a private profile, budget and approvers per user; Telegram group mentions as background work | A `gbot.users` session document, a `beforeTool` hook that refuses tools a user may not call | Built (M8) |
| Models | Providers registered from the environment, OpenAI-compatible servers from the config, a start-up check of every model and key, a model per job falling back to the agent's, computer use as plain tools for non-Claude vision models | pi-ai model catalog and providers | Built (M8) |
| MCP client | Remote, host and in-VM servers as `mcp__<server>__<tool>` tools; writes need approval; output marked untrusted; tool lists cached; in-VM servers installed once, given only named secrets, restarted after a restore; OAuth sign-in per user, tokens encrypted under `GBOT_SECRET_KEY`; servers added, reloaded and switched off while the agent runs, tools changed in place | MCP TypeScript SDK, SSH to the agent's computer | Remote and host built (M5); in the VM and OAuth built (M8) |
| Turn limits | A cap on the model requests and tool calls of one turn; a turn that reaches it ends `unanswered` with `step_limit` or `tool_call_limit` before the next tools run | `GenerationTask` hooks that count from the transcript and abort the generation, a `gbot.limit` entry | Built |
| Live definition | Change a running agent's model, instructions and sampling settings without a restart; a revision (a hash of the three) and an optional label reported with every turn and in rollouts | pi-durable `configure()` on every main conversation in one commit, a `gbot.definition` session document | Built |
| Sampling settings | `temperature`, `maxTokens`, `thinkingLevel` and provider parameters in the agent's definition, sent with every request; settings the model would not get are refused; each turn's rollout says which it ran with | pi-durable's `stream` settings read at every request, pi-ai request options, a `gbot.sampling` entry in each main conversation when the settings change | Built |
| Users at run time | An application makes, changes and removes users of a running agent over the API, each with a role, a conversation, and optionally a token, tools and a budget; removal erases the conversation; every change is an audit event | A `gbot.users.runtime` session document written in the commit that makes the conversation, a `Router` per user added and removed live, `Erasure` for removal | Built |
| Erasure | Erase one user's conversation on request or after `retention.idleDays` idle days: its rows, gbot's records of it, offloaded output and local working directories; finished after a crash | SQL deletes beneath pi-durable in the database gbot opened, `secure_delete` and a truncated WAL on SQLite, `VACUUM` on Postgres | Built |
| Audit trail | Who changed the agent's definition or erased a conversation, and when: events with no message text, written in the commit of the change, each carrying the hash of the one before | Entries of a conversation of its own (pi-durable never changes an entry), a `gbot.audit` session document for the head, SHA-256 over canonical JSON | Built |
| API | Send input, stream a conversation, read the transcript, manage routines; later approve drafts and inspect the task graph | `node:http` and `ws` on Node 22 | Built (M4); approvals built (M5); task graph later |

## Trajectory export (NeMo Gym rollouts)

Built on demand from the stored transcript (M5): `gbot export`, or `GET /v1/rollouts`, writes one line of
[NeMo Gym](https://github.com/NVIDIA-NeMo/Gym) rollout JSONL per turn (an input and what the agent did until the
next one). Nothing extra is stored while the agent runs; pi-durable keeps every entry, compacted or not.

| Field | Content |
| --- | --- |
| `schema` | `gbot-rollout/1`. New fields keep the version; a rename or removal bumps it |
| `responses_create_params` | The turn's first request as the OpenAI Responses API takes it: `input` (a `developer` message with the system prompt and sections in effect, then the context the model saw, as `message`, `function_call` and `function_call_output` items), `tools` (`type: "function"`), `model`, `parallel_tool_calls` |
| `response` | `output` items after the input: `reasoning` (thinking), `function_call`, `function_call_output`, assistant `message`s; `status`; summed `usage` |
| `reward` | From the owner's feedback (thumbs, then implicit signals), else the nightly judge, else `null`; the sample's reward in the rollouts an eval run writes. `gbot.reward` names the source (M7 (g)) |
| `agent_ref` | `{ "type": "responses_api_agents", "name": "<agent>" }` |
| `gbot` | Agent, conversation, turn index, input entry, trigger (`message` with its channels, or `routine`), times, whether the context was compacted, the definition it ran on (`definition`: revision, label, mixed), each request's model, finish reason and tokens, and signals: tool calls, tool errors, unanswered, error |

The context of each turn comes from pi-durable's `context({ at })`, so a turn after a compaction shows the summary the
model was given. `--no-email-bodies` replaces the bodies of received emails and of `send_email` emails. Token IDs and
log probabilities are not available from Anthropic's API and are left out.

## Evaluation

1. **Eval suites and runner:** run an agent over NeMo Gym input JSONL in fresh conversations and clean computers;
   write rollouts plus aggregate metrics (mean reward, pass@k). *(M7 (a): `defineSuite()` in TypeScript, Gym JSONL in
   and out, `gbot eval run`, a fresh SQLite storage and working directory per sample, k samples, results directory;
   M7 (b): a suite `machine` prepared once per run and copied for each sample, a Firecracker VM per sample booted from a
   copy of the prepared disk)*
2. **Graders:** exact match, regex, JSON schema, tool-call assertions, state checks on the computer, LLM-as-judge
   rubrics, and NeMo Gym resources servers through `/verify`. *(M7 (a): answer, JSON, tool-call, budget and command
   graders, the last in any language, such as Python; scores from 0 to 1, weighted, with required graders; M7 (b):
   `computerCheck()` state checks on the sample's machine; M7 (c): graders of the simulated world; M7 (d): `judge()`, a
   rubric of weighted criteria scored by Claude Sonnet 5.5 with its cost reported apart, and `gymVerify()`, a NeMo Gym
   resources server's `/verify`)*
3. **Simulated world:** fake clock for routines, simulated users, mocked connectors, policy-answered approvals.
   *(M7 (c): a suite `world` hosts each sample as `gbot serve` does, on a fake clock that `wait` steps move, with fake
   SendGrid and Telegram, an approval policy, a Haiku simulated user, and graders of emails, approvals, routines and
   what the user heard. Stub MCP servers are not built yet.)*
4. **NeMo Gym agent endpoint:** expose `/run` so Gym can drive gbot agents for benchmarks and RL.
5. **Online evaluation:** score a sample of live runs; turn approvals, rejections and edits into rewards.
6. **Regression gates and experiments:** compare agent versions on a suite; fail CI on drops; A/B live variants.
   *(M7 (e): `gbot eval compare` and `--baseline` against a committed `summary.json`, failing on a drop in mean
   reward or pass rate beyond `--max-drop`; suite `variants` (model, instructions, tools) run side by side with
   `--variants`, other providers allowed for comparison. A/B on live traffic is later.)*
7. **Durability evals:** kill the process at random commits and check the outcome is unchanged and no side effect ran
   twice. *(M7 (f): `runChaos()` and `gbot eval chaos` run each sample in a child process that SIGKILLs itself after a
   seeded random storage commit or `recordEffect()`, restart it until it finishes, and grade it; `effectsOnce()` checks
   the side-effect ledger. Not yet for suites with a world or a machine.)*
8. **Trajectory metrics:** turns, tool calls, errors, tokens, cost, cache hit rate, compactions, latency, restarts.

## Milestones

1. **Scaffold:** pnpm workspace, three packages, CI. *(merged in #1; manual and examples in #2)*
2. **Agent on pi-durable:** one Harness per server on SQLite, the `gbot chat` CLI; the agent resumes after `kill -9`
   mid-turn. *(merged in #3)*
3. **Agent's computer on Firecracker:** microVM `ExecutionEnv` with boot, snapshot on idle and restore; coding tools
   against it; live view; Firecracker under its jailer. *(done; examples in `coding-agent`, `vm-computer`,
   `computer-use`, `browser-use`, `live-view` and `desktop-agent`, and real agents with Claude in `bugfix-agent`,
   `research-agent` and `signup-agent`)*
   - Host setup: `infra/firecracker/setup.sh` installs pinned Firecracker, kernel and rootfs on nucbox and boots a test
     VM over a NAT'd tap device. *(#4)*
   - `firecrackerComputer()`: the VM boots at the first tool call and stops when idle, keeps a persistent disk, and is
     adopted after a gbot restart. Tools reach it through pi-env's daemon over SSH. Boots in about 2 s on nucbox. *(#5)*
   - Tools image: `setup.sh tools` installs git, build tools, Python tooling and Node.js 22 into the guest image
     inside a build VM, without sudo. *(#6)*
   - Desktop image: `setup.sh desktop` adds a 1280×800 Xvfb screen, Openbox and Tint2, xdotool, ImageMagick, x11vnc
     and pinned Chrome for Testing, run by an unprivileged `agent` user; `firecrackerComputer({ image: "desktop" })`
     boots it. *(#7)*
   - Computer use: `ComputerUse` runs Claude's `computer_toolset_20260801` members on the desktop through xdotool,
     in order, halting a batch at the first failure. pi-ai (1.7.0 too) sends only plain tools, so the bridge (now
     `withClientToolsets()`) rewrites each Anthropic request in pi-ai's `onPayload` hook into the toolset form. *(#8)*
   - Live view: `gbot view` and `startViewServer()` serve noVNC and a WebSocket bridge to the desktop's x11vnc, behind
     a random token. Viewers only watch unless `--control`: the bridge parses the viewer's RFB stream and passes only
     screen update requests, so view-only holds whatever the viewer's software does. *(#9)*
   - Browser use: `browserUse()` runs Claude's `browser_toolset_20260801` members on a `Browser`; `cdpBrowser()` works
     Chrome over the DevTools Protocol, with accessibility-tree reads, element references per document, tab IDs that
     survive reconnects, and an allowlist for `navigate`. The members share names with computer use, so gbot registers
     them as `browser_<member>`; `withClientToolsets()` strips the prefix in `onPayload`, puts it back on Claude's calls
     in pi-ai's `onProviderStreamEvent` hook, and adds each result's `browser_state` block, kept in the tool result's
     `details`. *(#10)*
   - Browser use in the VM: the desktop image starts Chrome with DevTools on the guest's 127.0.0.1:9222, and
     `gbot-cdp.socket` (systemd-socket-proxyd) passes the guest's port 9223 to it, since Chrome binds DevTools only
     to loopback. `desktopBrowser()` connects there and opens Chrome with `gbot-chrome` when it isn't running, so
     computer use, browser use and the live view share one Chrome. *(#11)*
   - Snapshot on idle: when idle, and at `close()`, the computer pauses the VM, has Firecracker write a full snapshot
     to `stateDir/snapshot`, and writes `snapshot.json` last; the next tool call loads it and deletes the files at
     once, so a snapshot is restored at most once. An incomplete snapshot, a mismatch with Firecracker, the kernel or
     the machine's configuration, a failed load or no SSH answer falls back to a cold boot from the disk, which the
     guest `sync`ed first. `idle: "stop"` keeps the old behavior. `desktopBrowser()` keeps its DevTools connection
     across a restore and drops it when the guest's boot ID changes. *(#12)*
   - Jailer: `firecrackerComputer({ jailer: true })` starts Firecracker through `gbot-jail`, a root-owned helper that
     `setup.sh jailer` lets gbot's user run with `sudo -n` and nothing else. It runs the jailer with fixed options:
     Firecracker as that user, in a fresh chroot under `/srv/gbot` that holds only `stateDir/jail` (bind-mounted in a
     private mount namespace), in a new PID namespace, and in a cgroup v2 that caps memory at `memMib` plus 256 MiB (512 MiB since milestone 6).
     *(#14)*
4. **Server and channels:** *(done; examples in `http-api`, `routines`, `email-agent`, `telegram-agent` and
   `multi-agent`)* Router feeding submissions, HTTP and WebSocket, then email and Telegram; cron routines
   as sleeping tasks. Decisions (2026-11-02): config in `gbot.config.ts` (`defineConfig()`), read by `gbot serve` and
   `gbot chat`; owner-only to start (bearer token; owner email and Telegram IDs in the config), owner messages steer;
   answers go to the owner, background work speaks only through `send_to_user`; the agent gets a `schedule` tool, and a
   missed routine runs its latest occurrence once (per routine: `skip` or `all`); inbound webhooks reach the server
   through a Cloudflare Tunnel on `dialogika.ai`; MCP moves to milestone 5. PRs in order: config, `gbot serve`, the
   HTTP and WebSocket API and the router (plain `node:http` and `ws`, no Hono) *(#17)*; routines, one durable
   `gbot.routine` task each, cron parsed by `croner` *(#18)*; SendGrid email (Inbound Parse webhook with a secret
   path, owners authenticated by DKIM or SPF, threaded replies through Mail Send) *(#19)*; Telegram (webhook checked by
   the `X-Telegram-Bot-Api-Secret-Token` header, owners by user ID in private chats, `setWebhook` at start, answers as
   plain-text replies split at 4096 characters) *(#20)*; several agents per server (Marco, 2026-11-02): `agents: [...]`,
   each with its own storage, API routes under `/v1/agents/<name>/`, email routed by recipient over one Inbound Parse
   URL, and a Telegram bot per agent *(#21)*; durable deliveries for email and Telegram (a `gbot.delivery` task per reply,
   stored before the webhook answers, retried with backoff for about 22 hours) *(#22)*.
5. **Memory and context:** layered memory, compaction while warm, file offload, approval gates, MCP (gbot as the
   client; servers remote, on the host or in the VM), NeMo Gym rollout export. With the approval gates: a `send_email`
   tool for third parties (config allowlist; anyone else needs the owner's approval), decided 2026-11-02. Marco settled
   the details on 2026-11-03 (PR order: gates, `send_email`, memory, compaction, MCP, rollout export). Approval gates:
   `requireApproval()` or `approvals.tools` gates a tool; the owner alone answers, by Telegram button, email reply, API
   or `gbot chat`; a request is stored with a four-character code and denied after 24 hours by default; no standing
   approvals *(PR (a))*; `send_email` (`email.send`: allowlist of addresses and domains, 20 a day and 5 per recipient
   without asking, owner copied, every email recorded, recipients' replies taken in as untrusted mail) *(PR (b))*; layered memory (profile, dated logs, expiring scratchpad, FTS5-searched notes and logs,
   Markdown skills; agent-written skills need approval; per agent, on by default) *(PR (c))*; compaction (background at
   70% of the window, summary by Haiku, last 10 turns kept word for word, full history kept) and tool output over 8 KB
   offloaded to a file *(PR (d))*; MCP client (config `mcp`: remote Streamable HTTP and host stdio servers, header
   tokens from the environment or `refreshingToken()`, tools `mcp__<server>__<tool>`, writes need approval by default,
   output marked untrusted, tool lists cached for a server that is down) *(PR (e))*; NeMo Gym rollout export (`gbot export`,
   `GET /v1/rollouts`, one Responses-shaped line per turn, no rewards yet, `--no-email-bodies`) *(PR (f))*.
6. **Hardening:** Postgres storage, helpers as child conversations, shell-command auto-review, telemetry. Marco
   settled the details on 2026-11-03 in the
   [milestone 6 decisions](https://claude.ai/artifact/QJ2bj7P81tb4BDxD7t5FXN). PRs in order: (a) host follow-ups: jailed
   VMs get 512 MiB above guest memory, `gbot-jail cleanup` and `sweep` remove jails and cgroups of stopped machines, a
   pool of four tap devices that computers take and keep, examples default to Haiku 5.5; (b) telemetry: an
   OpenTelemetry adapter for pi-durable's spans plus gbot's own, sent to Honeycomb, a `/metrics` endpoint, cost per
   agent and a daily budget; (c) shell-command auto-review: allow and deny rules, then Haiku, which allows, denies or
   asks the owner; (d) secrets out of context: declared in the config, written to a file in the guest, redacted from
   everything stored; (e) helpers: one `helper` tool over named profiles, in the background, one level deep, sharing
   the agent's computer; (f) Postgres: pi-durable's `Storage` on `pg`, a schema per agent, an advisory lock, no
   migration command.
7. **Evaluation:** eval runner, graders, simulated world; then the Gym agent endpoint and online evaluation. Marco
   settled the details on 2026-11-03 in the
   [milestone 7 decisions](https://claude.ai/artifact/MTWxxZDGkBYL36rdoGXiGR): all as recommended, graders in any
   language. PRs in order: (a) runner and basic graders; (b) clean computers per case and state checks; (c) simulated
   world (fake clock, fake channels, approval policies, simulated users); (d) LLM judge and Gym `/verify`; (e)
   regression gates and variants; (f) durability evals; (g) owner feedback as rewards, sampled online grading, and an
   SFT export of high-reward turns; (h) the NeMo Gym `/run` endpoint. *(M7 (g): thumbs on Telegram and email,
   `/v1/feedback`, `/good` and `/bad` in chat, approvals and corrections as implicit signals, a `gbot.feedback`
   document keyed by turn, an opt-in nightly Haiku judge on a sample, `gbot export --sft`, `gbot eval capture`. M7
   (h): `POST /v1/agents/<name>/gym/run` runs a Gym line as an eval case on a fresh agent in a simulated world and
   answers with the rollout and the `/verify` reward; `/gym/verify` passes through; off unless `gym` is set.)*
8. **Users, models, MCP in the VM:** the gaps from the deck review. *(done; examples in `providers-agent`,
   `training-export`, `users-agent`, `user-computers`, `vm-mcp` and `mcp-oauth`)* Marco decided on 2026-11-03 in the
   [milestone 8 decisions](https://claude.ai/artifact/8q9cUr9Ye8VJrDpzhksC5r): all as recommended, except that
   open-weights models are tested live only on a self-hosted server (a 16 GB GPU machine on the LAN). PRs: (a)
   providers; (b) a model per job and portable Claude-only features; (c) open weights and training exports; (d) users
   and roles; (e) a conversation per user; (f) a computer account per user; (g) MCP servers in the VM; (h) OAuth sign-in
   for MCP servers. *(M8 (a): Anthropic, OpenAI, xAI (Grok; Google before 2026-11-04) and OpenRouter registered by default, OpenAI-compatible servers
   under `providers`, other pi-ai providers on request, and a start-up check of every agent's model and key. M8 (b):
   a `models` map for helpers, compaction, auto-review and the feedback judge, each falling back to the agent's model
   when Claude has no key; computer use refused at start on a model that cannot read images. M8 (c): `gbot export --dpo`, `--from <rollouts.jsonl>`,
   Claude-written turns left out of SFT and DPO exports unless `--include-model`. M8 (d)+(e), in one PR: `users` with
   roles (owner, member, guest) and per-role and per-user tool policies; each user in a conversation of their own (the
   first owner keeps the root, where routines run), the conversation IDs kept in a session doc; a `beforeTool` hook
   refuses what a user may not call, helpers included; channels and the API route by user, with per-user API tokens;
   rollouts carry `gbot.user` (`--user`, `--exclude-user`); a private profile per user; per-user budgets; approvers
   per tool; Telegram group mentions as background work, off unless `telegram.groups`; a Linux account per user on the
   agent's machine, or a VM per user, with `computerPerUser`; MCP servers on the agent's machine over SSH with
   `runOn: "computer"`, installed once, secrets only by name, Playwright's in the desktop image; OAuth 2.1 sign-in
   to MCP servers per user, with dynamic client registration and tokens encrypted under `GBOT_SECRET_KEY`.)*

After M8: the pi packages moved to 1.7.0, and `gbot attach` (a terminal client on pi-tui that follows and steers a
running server's agent through `/v1/events?live=1`) was added. *(#84)*

Every milestone updates the Programmer's Manual and the examples.

## Development deployment

nucbox is behind NAT, so webhooks reach it through a Cloudflare Tunnel (`gbot-nucbox`) at `gbot.dialogika.ai`, and the
agents' email domain is `agent.dialogika.ai` (MX to SendGrid). Bring-up steps: the manual's
[Running gbot on a server](PROGRAMMERS_MANUAL.md#running-gbot-on-a-server).

## Open questions

- **Remote computer host.** Today gbot and the microVMs share one machine. A daemon on the KVM host that gbot drives
  over the network would let gbot run elsewhere, such as on macOS; not decided.
- **OAuth gaps.** No device flow for servers that offer it instead of a redirect, and no route to sign a user out.
  The first live test against a hosted server (Linear or Notion) is still to do.
- **One screen per machine.** With `computerPerUser: "account"`, users share the machine's one desktop and Chrome, so
  computer use and browser use should stay with owners; `"vm"` gives each user a screen of their own.
- **Simulated world.** Stub MCP servers, and durability evals for suites with a world or a machine, are not built.
- **Snapshot size.** A snapshot holds all of the guest's memory; a balloon device could shrink it.
