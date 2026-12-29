# Changelog

gbot has one version, shared by `@gbot/sdk`, `@gbot/server` and `@gbot/computer` and tagged `v<version>` in this
repository. `gbot --version` prints it and `GET /v1/health` returns it. Before 1.0, a breaking change bumps the minor
version. Merging a version bump to main tags it and publishes the release (`.github/workflows/release.yml`).

## Unreleased

- **`gbot attach --again <command>`.** On leaving, `gbot attach` prints `Left <agent>; it keeps running. Attach again
  with: gbot attach`, without the `gbot:` prefix. A program that wraps it under its own name passes its own command
  with `--again` (`again` in `runAttach`'s options), so its users are not told to run `gbot attach`.
- **Manage MCP servers without a restart.** Adding, changing or removing a server (`manageMcp`) and the owner's first
  OAuth sign-in now change the running agent's tools in place, instead of restarting `gbot serve`: `PUT` and
  `DELETE /v1/mcp/servers/:name` answer `reloaded: true` (and `restarting: false`). New routes reload every server or
  one (`POST /v1/mcp/reload`, `POST /v1/mcp/servers/:name/reload`) and switch one off or on again, the config's too
  (`POST /v1/mcp/servers/:name/disable`, `/enable`; kept as `"disabled"` in the list file; settings, secrets and
  sign-ins stay). `GET /v1/mcp` shows `state: "disabled"` and `disabled`. `gbot attach` has `/mcp`, `/mcp reload
  [name]`, `/mcp disable <name>` and `/mcp enable <name>`; the dashboard's MCP tab has Reload all, and Reload,
  Disable or Enable on each server. In code: `Mcp.reload(names?)` with `load` and `onChange`, `AgentHost.install()`
  and `AgentHost.extensions`, `Approvals.regate()`, `ManagedMcp.setEnabled()` and `disabled()`, and
  `AttachClient.mcp()` and `mcpAction()`. `oauthWebhook()` also takes a function, read at each sign-in. The `gbot.mcp`
  extension always has its prompt section, so a reload that brings the first tools does not change the prompt.
  Example `mcp-manage` shows it.

- **Chats.** The owner can open chats beside the agent's main conversation, each with its own history and context,
  while memory, skills, MCP servers and the computer stay shared. `GET` and `POST /v1/chats`, `PATCH /v1/chats/:id`
  (rename), and `chat` on `POST /v1/messages`, `GET /v1/transcript`, the `/v1/events` WebSocket and
  `GET /v1/rollouts` (rollouts name it in `gbot.chat`; `gbot export --chat <id>`). `DELETE /v1/chats/:id` deletes a
  chat and removes its conversation from the storage, as erasure does (`removeConversations`, now shared by both).
  `gbot attach` has `/new`, `/chats`, `/rename` and `/delete`, and `--chat <id>`; the dashboard's Chat tab has a chat
  menu, New chat, Rename and Delete. Channels and routines stay in the main chat. With `users`, chats are the first
  owner's. Example `chats-agent`.

- **Products on gbot name themselves in the dashboard.** `product: { name, version? }` in the config replaces gbot's
  name and version in the dashboard's header, title and sign-in card, and `GET /v1/health` returns it as `product`
  (`version` stays gbot's). The agent menu shows only when the server hosts two or more agents.

- **`gbot attach` polish.** A message shows as soon as you press Enter, not when the server has stored it. A spinner
  and the seconds so far turn on the status line while the agent works, and stop when it is idle or waits for you.
  A request waiting for approval is the bottom of the screen, right above the editor, and the status line says
  "waiting for your approval". Tool calls, their results and compaction notes are hidden by default: `--activity`
  or `/activity` shows them.

- Run the OpenRouter example offline by default, even when a key is set. Select the strict Qwen4 route
  with `--qwen4` and explicitly add `--live` for billable requests.

- Add `qwen/qwen4-35b-a3b` to the built-in and named OpenRouter catalogs, including routing variants.

- The offline routines example recognizes completed tool calls after a memory update on restart and sends the reminder once.

- Optional per-agent `modelPolicy` validates ordered aliases, provenance and model capabilities. Missing jobs inherit the primary model. Durable attempts support bounded failover and named timer and turn-count routes. Incomplete reviewer responses require owner approval.

- **OpenRouter routing.** A `providers` entry can be OpenRouter with settings, under a name of your own:
  `providers: { "openrouter-zdr": { openrouter: { routing: { zdr: true } } } }`, then
  `model: { provider: "openrouter-zdr", modelId: "google/gemini-3.7-flash" }`. Settings: `routing` (OpenRouter's
  `provider` object: zero data retention, `data_collection`, `sort`, `only`, `max_price` and the rest), `autoRouter`
  (`allowedModels`, `excludedModels`, `costTier` for `openrouter/auto`), `fallbacks` and `baseUrl` (such as the EU
  endpoint). Every OpenRouter model, on the built-in `openrouter` provider too, also takes the routing variants
  `:nitro`, `:floor` and `:exacto`, and a request is priced by the model that answered it, so `openrouter/auto` and
  fallbacks count against the budget (they counted $0 before). New example `openrouter-routing`.
  Validate routing and fallback restrictions before sending. Prefer reported costs, retain estimates and flag unknown charges.
- **Apache 2.0.** gbot is open source under the Apache License, Version 2.0: `LICENSE` and `NOTICE` replace
  `COPYRIGHT` in the repository and in every release file, each source file's header reads
  `Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0`, and the packages' `license` is
  `Apache-2.0`.

- **Ergo moved to its own repository.** `agents/ergo`, its release script (`scripts/ergo-release.ts`), its download
  site and its tests now live in a separate repository, with their history, and use gbot's packages from a pinned
  submodule. gbot's releases no longer carry the Ergo tarballs, `scripts/release.ts` no longer takes `--no-ergo`, and
  the workspace no longer has `agents/`. Installed Ergo releases are unaffected; an Ergo run from a gbot checkout
  (`~/gbot/agents/ergo`) moves to a checkout of the Ergo repository, as its user manual describes.

- **Copyright.** `COPYRIGHT` states the terms in full, and the copyright line now also heads the CI workflows,
  systemd units, desktop entry, workspace file, Firecracker versions and the download site's Worker config;
  `test/release.test.ts` checks them.

## 0.5.2 (2026-12-14)

- **One-click approvals.** `gbot attach` (and so `ergo chat`) answers the oldest request waiting with one key: `y`
  approves, `n` denies, `t` approves for this task, `a` always allows the tool, and `Y` approves every request
  waiting; the request shows the keys it takes. `gbot chat` takes a line of just `y`, `n`, `t` or `a`. The dashboard's
  chat shows each request waiting as a card with Approve, Deny, For this task and Always allow buttons, and an
  "Approve all" button when two or more wait; the Approvals tab has the same buttons. Telegram requests get For this
  task and Always allow buttons below Approve and Deny.
- **Fix: a request answered on one surface stays waiting on the others.** Approving on the dashboard left `ergo chat`
  showing the request (and "2 waiting for you") and answering "already approved". WebSocket clients now also get an
  `approval` event when a request is decided, wherever it was, so `gbot attach` and the dashboard clear it; a late
  answer in `gbot attach` shows the request as it was decided. On Telegram, a request decided elsewhere loses its
  buttons and says where it was decided.
- **"For this task" and "always allow".** An owner can answer a request so that later calls of the same tool run
  without asking: until their next message (`task`), or until they revoke it (`always`). Either also approves the
  other waiting requests of that tool. Calls that ran without asking are recorded (`decidedBy: "task"` or
  `"always"`). The dashboard's Approvals tab lists the always-allowed tools with a Revoke button; the API has
  `GET /v1/approvals/always` and `DELETE /v1/approvals/always/<tool>` (`mcp__<server>__*` for a whole server), and
  `POST /v1/approvals/<code>` takes `"task"` and `"always"` (owners only). Email replies and Telegram messages take
  `task` and `always` too. A tool marked `requireApproval(tool, { alwaysAsk: true })`, named in the new
  `approvals.alwaysAsk`, or an MCP tool its server marks destructive (`destructiveHint: true`) still asks every time.
- **Ergo.** `ergo mcp` shows, under each server, the tools you always allow; `ergo mcp revoke <server> [<tool>]` asks
  again.
  Removing a server forgets its always-allowed tools. The user guide's "Answering approvals" and MCP sections explain
  it all.
- **Ergo on a model server of your own.** Ergo no longer needs an Anthropic key: `ergo setup` asks at step 1 whether
  the model is Claude or a server that speaks the OpenAI Chat Completions API (llama.cpp, vLLM, Ollama, LM Studio),
  checks the server's `/models`, and offers its models. New settings `GBOT_MODEL_URL`, `GBOT_MODEL_KEY`,
  `GBOT_MODEL_CONTEXT`, `GBOT_MODEL_MAX_TOKENS` and `GBOT_MODEL_IMAGES`; side jobs run on the same model, so nothing
  goes to Anthropic. `ergo doctor` checks the server instead of the key, `ergo status` names it, and setup offers the
  desktop only for a model that reads images. The user guide's "Your own model server instead of Claude" covers what
  the model needs (tool calling, 32k context).

## 0.5.1 (2026-12-13)

- **`ergo update` and `ergo start` on macOS restart Ergo reliably.** `launchctl bootout` returns while the old Ergo is
  still stopping, so loading the agent again right after failed with "launchctl bootstrap failed: Bootstrap failed: 5:
  Input/output error" (seen updating 0.4.0 to 0.5.0). Ergo now waits until launchd has let the old job go, and retries
  a bootstrap that launchd still refuses for a few seconds; `ergo stop` waits the same way.
- **`ergo setup` takes `GBOT_LISTEN` from the shell.** A variable set in the shell wins over the settings file, as it
  does when Ergo runs, so `GBOT_LISTEN=127.0.0.1:8097 ergo setup` keeps that address instead of asking for another
  port when 8080 is in use.

## 0.5.0 (2026-12-13)

- **Which computer Ergo uses, with examples.** `ergo status` has a `computer` line: local, microVM sandbox, or microVM
  with the desktop. The user guide's "Ergo's computer" (and the manual's) shows how to tell which one Ergo uses, and
  has a worked example for each: cloning a repository and running its tests in the microVM, and filling in a web form
  in Chrome on the desktop while you watch it in the live view.
- **`ergo export`.** An installed Ergo now exports its conversations without a gbot checkout: `ergo export` writes its
  turns as NeMo Gym rollout JSONL, or with `--sft`, `--dpo` or `--rlvr` as training data, with `gbot export`'s options
  (`--since`, `--until`, `--out`, `--no-email-bodies`, `--min-reward`, `--max-tokens`, `--include-model`, `--unrated`,
  `--judge-model`). It asks the running Ergo, or reads `~/.ergo/data` while Ergo is stopped. Without `--out`, it writes
  `ergo-<kind>-<today>.jsonl` in the current folder when its output is a terminal.
- **MCP servers in Ergo.** `ergo mcp` lists Ergo's MCP servers and what needs you; `ergo mcp add <name> <url>`
  (`--token` asks for a bearer token without echoing it, `--oauth` signs in in the browser), `ergo mcp add <name> --
  <command> ...` (a program over stdio, `--env NAME` asks for a value), `ergo mcp add <name> --json '<entry>'` (an
  entry as a server's documentation gives it for Claude), `ergo mcp remove` and `ergo mcp login`. Each server is
  checked as it is added, and Ergo restarts in place to load its tools. The dashboard has an MCP tab that does the
  same. Servers live in Ergo's storage, so `ergo update` keeps them; tokens are encrypted under `GBOT_SECRET_KEY`,
  which `ergo setup` (and, for older installs, `ergo start`) now makes. `ergo status` and `ergo doctor` report each
  server. See the user guide's "More tools: MCP servers".
- **MCP servers added while the agent runs.** `manageMcp: true` lets owners add and remove MCP servers through
  `PUT` and `DELETE /v1/mcp/servers/<name>` and the dashboard's MCP tab. They are kept in
  `<storage>/mcp-servers/<agent>.json` in Claude Code's `mcpServers` format (`${NAME}` references allowed), with
  header and environment values encrypted under `GBOT_SECRET_KEY`; a server is checked before it is kept, and one that
  cannot start (a missing value) is reported instead of stopping the agent. `GET /v1/mcp` lists every server, its
  source, state and tools. `gbot serve` restarts in place after a change (`StartGbotOptions.restart`), and after an
  owner's first OAuth sign-in, so the tools are there at once. `Mcp.test()` checks a server's settings. Example:
  `examples/mcp-manage`.
- **OAuth sign-in without a public URL.** Without `http.publicUrl`, MCP sign-ins come back to
  `http://localhost:<port>/v1/oauth/callback`, so a sign-in in a browser on the same machine needs no tunnel. A client
  registered for another callback URL registers again.

- **Ergo's download site.** `agents/ergo/site` is a Cloudflare Worker that serves Ergo behind one password (HTTP Basic
  authentication): a page with the install command, `curl -fsSL -u 'ergo:<password>' https://<site>/install.sh | sh`,
  which downloads the release for the machine, checks its SHA-256 and runs its installer; the user guide; and the
  releases with their `SHA256SUMS`, from an R2 bucket. `publish.sh` uploads a release. The installer sets
  `ERGO_UPDATE_URL` to the site, with the password, so `ergo update` alone finds later releases: `ergo update` now sends
  a user name and password in that URL as HTTP Basic authentication, and `ergo setup` keeps `ERGO_UPDATE_URL` from the
  shell.

## 0.4.0 (2026-12-13)

- **Ergo as a release.** Each release now carries `ergo-<version>-darwin-arm64.tar.gz` and
  `ergo-<version>-linux-x64.tar.gz`: Ergo compiled to JavaScript with its packages, Node.js 22.24.0, `install.sh`, the
  `ergo` command and a user guide, and no source, examples or training code. `install.sh` copies it to
  `~/.ergo/versions/<version>` (with `~/.ergo/current` pointing at it) and runs `ergo setup`.
  `node scripts/ergo-release.ts` builds them (`--org` writes the guide for an organization, `--platform all` adds
  darwin-x64 and linux-arm64), and `scripts/release.ts` includes them (`--no-ergo` leaves them out).
- **`ergo setup` is a configurator.** Nine steps: the API key (checked against Anthropic), the model (Sonnet 5.5 by
  default, Haiku 5.5 or Opus 5.5), dashboard access, time zone, dashboard token, Telegram (the bot checked, the owner
  found from a first message to the bot), email (a mailbox, its service recognized from the address or the domain's MX records, so a Google Workspace
  domain gets Gmail's servers; its IMAP and SMTP logins checked, allowed senders, a test email), Honeycomb telemetry (the key checked) and, on Linux x86_64, the microVM and its desktop. It ends with
  `ergo doctor`, which now also checks the Telegram bot and the mailbox. Ergo's default model is now Sonnet 5.5.
- **`ergo update` and `ergo guide`.** `ergo update <file, folder or URL>` installs a newer release beside the current
  one, checked against `SHA256SUMS`, switches to it and restarts Ergo, keeping settings and storage;
  `ERGO_UPDATE_URL` names a folder of releases so `ergo update` alone finds the newest; `--rollback` goes back.
  `ergo guide` opens the user guide; `ergo status` lists the channels.
- **Telegram without a webhook.** `telegram.polling: true` has gbot ask Telegram for updates (`getUpdates`) instead of
  taking them at a webhook, so a server on a laptop or behind a firewall needs no tunnel, public URL or secret. Ergo
  polls unless `GBOT_TELEGRAM_WEBHOOK_URL` is set. Example: `examples/telegram-polling`.
- **Email from a mailbox.** `email.imap` reads the agent's own mailbox over IMAP (new mail is taken as it arrives and
  every `pollSeconds`, and marked read once stored) and `email.smtp` sends over SMTP, threaded, instead of SendGrid:
  no webhook, tunnel or domain needed. The sender is checked against the mailbox server's `Authentication-Results`
  (DKIM, SPF or DMARC for the sender's domain). Passwords come from `GBOT_EMAIL_PASSWORD`. Ergo takes `GBOT_IMAP_HOST`,
  `GBOT_SMTP_HOST` and their ports. Example: `examples/mailbox-agent`.

- **A skill for coding agents in the library release.** The release gains `gbot-skill-<version>.tar.gz`: the
  `build-gbot-agent` skill rewritten for a project that installed gbot from the tarballs (install check, the starter
  agent as its template, offline run, eval suite, live run, no references to the repository's examples). It carries
  the Programmer's Manual, the architecture and a map from each feature to its manual section and config fields, so
  unpacked into `.claude/skills/` it needs nothing else. See "A skill for coding agents" in the manual.

## 0.3.0 (2026-12-09)

- **Library release.** Each release now carries what a project needs to use gbot without cloning the repository:
  `gbot-sdk`, `gbot-computer` and `gbot-server` as npm tarballs compiled to JavaScript with type declarations (the
  `gbot` command included), `gbot-firecracker` with the microVM host's `setup.sh` and desktop image files,
  `gbot-docs` with the Programmer's Manual and the architecture (no examples, Ergo or training code), and
  `SHA256SUMS`. `node scripts/release.ts` builds them, and the release workflow attaches them. A project installs the
  packages from a `vendor/` directory with npm (pnpm with two overrides); see "Installing a release" in the manual.
- **Starter agent in the manual.** "Starter agent" lists a complete small agent (package.json, agent, config, a
  program that runs it, an eval suite) that runs offline on a scripted model, then live on Claude. The manual's
  server, CLI and Firecracker steps now read for a project that installed the release, with the repository's way
  kept beside them.
- **Copyright.** Every source file starts with "Copyright (c) 2026 Graziano Labs Corp. All rights reserved.", and the
  packages carry `COPYRIGHT`.
- **Install Ergo and run it in the background with the `ergo` command.** `agents/ergo/install.sh` installs the
  packages and runs `ergo setup`, which asks for the API key, model, network access, time zone and (Linux x86_64)
  the microVM, writes `~/.ergo/.env` (mode 600, with a new token), puts `ergo` in `~/.local/bin`, and starts Ergo.
  `ergo start` and `ergo stop` run it as a systemd user service (Linux) or launchd agent (macOS) that starts at boot
  or login; `ergo status` shows the service, address, model, spending today, approvals waiting and next routines;
  `ergo chat` is the TUI, `ergo dashboard` opens the dashboard logged in, `ergo logs` follows the log, `ergo doctor`
  checks Node, the key, the port, the service and the microVM host, and `ergo serve` runs in the foreground. Settings
  from an earlier `agents/ergo/.env` are taken over, with the storage left where it was. The user manual's install,
  configure, start, keep-running and update sections now use it.
- **Ergo user manual: TUI and API.** Section 8 is now two: "TUI" (`pnpm gbot attach`, its keys, from another machine)
  and "API" (a tested `curl` example for messages, approvals, routines, memory and skills, the model, the audit
  trail, spending, metrics, rollouts and compaction).
- **Ergo's docs explain its sandbox.** The user manual's intro and "Ergo's computer" section set the microVM sandbox
  (`GBOT_FC=1`: own disk and IP, no access to the host) beside the default local computer (no sandbox), and show how
  to switch to the local computer to have Ergo troubleshoot the host.
- **The dashboard's chat shows screenshots and renders markdown.** The last screenshot (or other image) a tool
  returned before an answer shows above it; click it to enlarge. The agent's messages are rendered as markdown
  (headings, emphasis, code, lists, quotes, tables, links) without ever reading them as HTML. `GET /v1/transcript`
  takes `?images=1` for those images. Ergo's desktop instructions now say to describe the screen in words rather than
  point to a screenshot, since Telegram and email show none. Example: `examples/dashboard-chat`.
- **Fix: computer and browser use turned on mid-conversation.** pi-ai 1.7 sends tools that join a conversation later
  in `tool_addition` blocks, which gbot passed on as plain tools, so the API refused the request ("input_schema: JSON
  schema is invalid"). `withClientToolsets()` now moves those members into the toolset entry, and honours
  `tool_removal` of members.
- **Ergo uses the desktop.** With `GBOT_FC=1` and `GBOT_FC_IMAGE=desktop`, Ergo gets Claude's computer use tools, a 2 GiB VM
  and desktop instructions; `GBOT_VIEW_LISTEN` serves the live view of its screen from `gbot serve`.
- **Ergo reads `.env`.** `agents/ergo/.env.example` lists every setting (optional ones commented out); `pnpm serve`,
  `pnpm chat` and the new `pnpm gbot <command>` in `agents/ergo` read `.env` from there.
- **Ergo user manual.** [agents/ergo/USER_MANUAL.md](agents/ergo/USER_MANUAL.md) takes an owner from a fresh machine
  to a running Ergo (install, `.env`, the dashboard from another machine, Telegram through a tunnel, email, the
  microVM computer, a systemd service) and explains day-to-day use and troubleshooting.
- **Ergo sends telemetry to Honeycomb** when `HONEYCOMB_API_KEY` is set (traces in the `ergo` dataset).

## 0.2.0 (2026-12-04)

- **Dashboard.** `gbot serve` serves a web dashboard at `/dashboard`: chat, approvals (approve or deny), routines
  (add, delete), skills, memory (edit the profile, search) and spending, over the existing API and its WebSocket.
  `gbot serve` prints its address.
- **Skills the agent deletes.** A `skill_delete` tool removes a skill the agent wrote, with the owner's approval.
  `GET /v1/memory/skills/:name` reads a skill, and `DELETE /v1/memory/skills/:name` deletes one the agent wrote.
- **Turn routines.** A config routine with `everyTurns: N` runs after every N of the owner's answered messages
  instead of on a clock; the count is stored, so it carries across restarts. `GET /v1/routines` shows `turnsLeft`.
- **Skill edits and history.** A `skill_edit` tool changes part of a skill the agent wrote in place
  (`old_text` to `new_text`), with the owner's approval. Every version a save, edit, restore or delete replaces is
  kept (the newest 20): `GET /v1/memory/skills/:name/history`, `POST /v1/memory/skills/:name/restore`, and
  `deletedSkills` in `GET /v1/memory`. The dashboard shows a skill's versions and restores one, or a deleted skill.
- **Skill use, pins and archiving.** gbot records when each skill was last loaded or written and how many times it
  was loaded (`skillUse` in `GET /v1/memory`). `PUT /v1/memory/skills/:name/pin` pins one: the agent cannot delete it
  and it is never archived. `memory.archiveSkillsAfterDays` archives the agent's unpinned skills left unused that long
  (deleted with their history kept, restorable, noted in the day's log). The dashboard shows use and pins.
- **Ergo (`agents/ergo`).** A ready-made personal agent: memory, routines it schedules itself, skills it writes,
  edits and deletes (a `review` after every 10 messages and a nightly `learn` routine), its own computer, Telegram and email, and the dashboard.

## 0.1.0 (2026-12-01)

The first numbered version. It covers everything built so far:

- **Agents and the server.** `defineAgent()`, `AgentHost` with recovery on open, `gbot serve` with a config file, the
  router, the HTTP and WebSocket API, routines, email (SendGrid) and Telegram channels with durable replies, and
  several agents on one server.
- **The agent's computer.** A Firecracker microVM (optionally jailed) or the local machine, with shell, files,
  computer use, browser use, snapshots on idle and `gbot view`.
- **Context and safety.** Approval gates, `send_email`, layered memory, compaction, MCP servers (also inside the VM,
  with OAuth), telemetry, budgets, shell-command review, secrets, helpers, Postgres storage, turn limits, an audit
  trail, erasure and retention, users with roles and a computer per user, and skills.
- **Models.** Anthropic, OpenAI, xAI's Grok, OpenRouter and OpenAI-compatible servers, with a model per job.
- **Evaluation and training.** Suites, graders, clean machines per sample, a simulated world, an LLM judge, baselines,
  durability evals, feedback as rewards, a NeMo Gym endpoint, rollout export (SFT, DPO, RLVR), training rounds and
  model sweeps.
- **pi-durable 1.7.0.** pi-durable, pi-ai, chord, pi-env and pi-telemetry move from 1.4.0 to 1.7.0. A storage that
  1.7.0 has opened can no longer be opened by a gbot on 1.4.0: copy storage directories before upgrading.
- **`gbot attach`.** A terminal client that follows a running agent live (streaming text, tool calls and their output)
  and steers it: send messages, interrupt with Esc, approve or deny gated calls. `AttachClient` does the same from a
  program.
- **The `build-gbot-agent` Claude Code skill**, shipped as the `gbot` plugin.
- **`gbot --version`**, and `version` in `GET /v1/health`.
