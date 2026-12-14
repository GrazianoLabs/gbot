# gbot

gbot is a server for durable, always-on AI agents. Agents are durable workflows built on
[pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable): every model turn, tool call and piece
of state is committed to storage before anything is shown, so a killed process picks up where it stopped. An agent
runs on Claude, GPT, Grok, a model through OpenRouter or an open-weights model on your own GPU, and can serve one
person or several, each with a role, a conversation and a computer account of their own.

The system has three parts:

- **Agent:** a TypeScript definition (model, instructions, tools, durable tasks) written with `@gbot/sdk`. The config
  can run the same agent on another provider, and pick other models for jobs such as compaction and auto-review.
- **gbot server:** hosts one or more agents, each on a pi-durable Harness and owns the database, context, memory, messaging,
  scheduling and tool calls (`@gbot/server`). It knows the agent's users and their roles, and connects the agent to MCP
  servers, remote, on the host or inside the agent's computer, with OAuth sign-in per user.
- **Agent's computer:** a sandbox the agent's tools reach through pi-durable's `ExecutionEnv` (`@gbot/computer`): a
  Firecracker microVM or a local directory for development. Each user works as a Linux account of their own on it, or
  on a VM of their own. It holds no agent state, so it can be stopped when idle and rebuilt at any time.

| Read | For |
| --- | --- |
| [Programmer's Manual](docs/PROGRAMMERS_MANUAL.md) | Building agents on gbot today |
| [Tutorial](docs/TUTORIAL.md) | A guided tour of gbot, one example at a time |
| [Advanced tutorial](docs/ADVANCED_TUTORIAL.html) | Interactive HTML lessons on the advanced examples (approvals, auto-review, secrets, memory, compaction, helpers, MCP, a real agent on Firecracker, evals, chaos, training data); open it in a browser |
| [Examples](examples/README.md) | Runnable programs, tested in CI |
| [The gbot plugin for Claude Code](#using-claude-code) | Building your own agent on gbot with Claude Code |
| [Setting up a Firecracker host](docs/PROGRAMMERS_MANUAL.md#on-a-new-machine) | Preparing a new Linux machine with KVM for the agent's computer |
| [Architecture](docs/ARCHITECTURE.md) | The design, decisions and milestones |

> Status: every planned feature is built and documented in the [Programmer's Manual](docs/PROGRAMMERS_MANUAL.md).
> That covers durable agents and recovery after `kill -9`; the agent's computer (Firecracker microVMs, optionally
> jailed, with a desktop, Chrome, computer use, browser use, a live view and snapshot on idle); the server
> (`gbot.config.ts`, `gbot serve`, the HTTP and WebSocket API, the web dashboard, routines, email, Telegram, several agents per server,
> durable replies); approvals, `send_email`, layered memory, compaction, MCP and rollout export; telemetry, budgets,
> shell-command review, secrets, helpers and Postgres; evaluation (suites, graders, clean machines per sample, a
> simulated world, an LLM judge, baselines, durability evals, feedback as rewards, a NeMo Gym endpoint); and several
> users with roles, models beyond Anthropic (OpenAI, xAI's Grok, OpenRouter and your own OpenAI-compatible server), a
> model per job, a computer per user, MCP servers inside the VM and OAuth sign-in to MCP servers; and training an
> open-weights model on the agent's own traffic (SFT and DPO data from evals and live turns, replay to teacher models,
> supervised and GRPO fine-tuning rounds with `training/round.sh`, and model sweeps gated on the base model). The API
> can still change.
>
> **Version 0.5.2.** `@gbot/sdk`, `@gbot/server` and `@gbot/computer` share one version, tagged `v<version>` in this
> repository; `gbot --version` prints it and `GET /v1/health` returns it. Changes are listed in
> [CHANGELOG.md](CHANGELOG.md). Each GitHub release attaches the library on its own (the three packages as npm
> tarballs, the Firecracker host setup and the programming docs), for projects that use gbot without cloning it; see
> [docs/LIBRARY.md](docs/LIBRARY.md) and [Installing a release](docs/PROGRAMMERS_MANUAL.md#installing-a-release).

## Layout

| Path | Package | What it holds |
| --- | --- | --- |
| `packages/sdk` | `@gbot/sdk` | `defineAgent()`; compiles an agent to pi-durable agent choices and extensions |
| `packages/computer` | `@gbot/computer` | The agent's computer: `firecrackerComputer()` (snapshot on idle, optional jailer), `localComputer()` and `testVm()` for development; `computerUse()` and `browserUse()` with `desktopBrowser()` and `cdpBrowser()` |
| `packages/server` | `@gbot/server` | `AgentHost`: one agent on one Harness, with recovery on open; `startGbot()`: one or more agents with their users, router, routines, email and Telegram channels, MCP servers and the HTTP API; model providers and the model per job; evals; `startViewServer()`; the `gbot serve`, `gbot chat`, `gbot attach`, `gbot view`, `gbot export` and `gbot eval` CLI |
| `examples/` | | Runnable examples; see [examples/README.md](examples/README.md) |
| `agents/` | | Ready-made agents to run as they are or start from: [ergo](agents/ergo/README.md), a personal agent that runs in the background, with routines, self-written skills and the dashboard; its [user manual](agents/ergo/USER_MANUAL.md) covers installation and setup |
| `infra/firecracker` | | `setup.sh` prepares a KVM host to run the agent's microVMs; `gbot-jail`, the jailer's root helper |
| `scripts/release.ts` | | Builds the library release attached to each GitHub release: compiled package tarballs, the Firecracker setup and the docs bundle ([docs/LIBRARY.md](docs/LIBRARY.md) is its README) |
| `training/` | | The fine-tuning trainer for open-weights models (Qwen 3.5, Nemotron 3 Nano): `round.sh` and the Python prep, SFT and GRPO scripts; see [training/README.md](training/README.md) |

## Getting started

Requires Node.js 22.19 or later and pnpm 10. Everything except the Firecracker computer runs on Linux or macOS
(CI runs on Linux).

```bash
pnpm install
pnpm check          # biome, typecheck, tests (including every example)
pnpm hello          # faux model; set ANTHROPIC_API_KEY to use Claude
pnpm gbot chat examples/cli-chat/src/agent.ts --faux             # chat in the terminal
pnpm --filter @gbot/example-http-api serve:faux                  # gbot serve: the HTTP and WebSocket API
pnpm gbot attach                                                 # follow and steer the running agent (GBOT_TOKEN)
pnpm --filter @gbot/ergo start                         # Ergo, a personal agent that writes its own skills
```

`gbot serve` also serves a web dashboard at `/dashboard` (chat, approvals, routines, skills, memory, spending); see
[The dashboard](docs/PROGRAMMERS_MANUAL.md#the-dashboard). Every example runs offline. To run an agent around the clock, reachable over HTTP, email and Telegram through a
Cloudflare Tunnel, follow [Running gbot on a server](docs/PROGRAMMERS_MANUAL.md#running-gbot-on-a-server).

## Examples

[examples/README.md](examples/README.md) lists all 52 examples with what each shows and its run command. Each runs
offline on a scripted model; with `ANTHROPIC_API_KEY` set the model-backed ones call Claude Haiku 5.5, and
`GBOT_MODEL` picks another model, such as `claude-sonnet-5-5`. The other variables they read are in
[Running the examples](docs/PROGRAMMERS_MANUAL.md#running-the-examples). Where to start:

| Area | Examples |
| --- | --- |
| Putting it together | [subscriber-care](examples/subscriber-care/src/main.ts): an IPTV care agent with a CRM over MCP, per-subscriber conversations, supervisor-approved credits and an eval suite with attacks |
| Real agents on a microVM | [bugfix-agent](examples/bugfix-agent/src/main.ts), [research-agent](examples/research-agent/src/main.ts), [signup-agent](examples/signup-agent/src/main.ts) |
| Defining and hosting an agent | [hello-agent](examples/hello-agent/src/main.ts), [custom-tool](examples/custom-tool/src/main.ts), [durable-reminder](examples/durable-reminder/src/main.ts), [crash-recovery](examples/crash-recovery/src/main.ts), [cli-chat](examples/cli-chat/src/agent.ts) |
| The server and its channels | [http-api](examples/http-api/src/main.ts), [attach-agent](examples/attach-agent/src/main.ts), [dashboard-chat](examples/dashboard-chat/src/main.ts), [routines](examples/routines/src/main.ts), [email-agent](examples/email-agent/src/main.ts), [telegram-agent](examples/telegram-agent/src/main.ts), [multi-agent](examples/multi-agent/src/main.ts), [users-agent](examples/users-agent/src/main.ts), [postgres-agent](examples/postgres-agent/src/main.ts), [telemetry](examples/telemetry/src/main.ts) |
| Tools, safety and context | [approval-agent](examples/approval-agent/src/main.ts), [outreach-agent](examples/outreach-agent/src/main.ts), [reviewed-shell](examples/reviewed-shell/src/main.ts), [secrets-agent](examples/secrets-agent/src/main.ts), [helpers-agent](examples/helpers-agent/src/main.ts), [memory-agent](examples/memory-agent/src/main.ts), [skills-agent](examples/skills-agent/src/main.ts), [context-agent](examples/context-agent/src/main.ts) |
| MCP | [mcp-agent](examples/mcp-agent/src/main.ts), [mcp-oauth](examples/mcp-oauth/src/main.ts), [mcp-manage](examples/mcp-manage/src/main.ts), [vm-mcp](examples/vm-mcp/src/main.ts) |
| The agent's computer | [vm-computer](examples/vm-computer/src/main.ts), [coding-agent](examples/coding-agent/src/main.ts), [user-computers](examples/user-computers/src/main.ts), [computer-use](examples/computer-use/src/main.ts), [browser-use](examples/browser-use/src/main.ts), [live-view](examples/live-view/src/main.ts), [desktop-agent](examples/desktop-agent/src/main.ts) |
| Evaluation | [eval-basics](examples/eval-basics/src/suite.ts), [eval-vm](examples/eval-vm/src/suite.ts), [eval-world](examples/eval-world/src/suite.ts), [eval-judge](examples/eval-judge/src/suite.ts), [eval-compare](examples/eval-compare/src/suite.ts), [eval-chaos](examples/eval-chaos/src/suite.ts), [live-agent-evals](examples/live-agent-evals/src/main.ts), [feedback-agent](examples/feedback-agent/src/main.ts), [gym-endpoint](examples/gym-endpoint/src/main.ts), [rollout-export](examples/rollout-export/src/main.ts) |
| Other models and training | [providers-agent](examples/providers-agent/src/main.ts), [training-export](examples/training-export/src/main.ts), [live-training-data](examples/live-training-data/src/main.ts), [traffic-replay](examples/traffic-replay/src/main.ts), [model-sweep](examples/model-sweep/src/main.ts), [training-round](examples/training-round/src/main.ts), [rlvr-round](examples/rlvr-round/src/main.ts) |

## Using Claude Code

gbot is also a [Claude Code](https://claude.com/claude-code) plugin. The `gbot` plugin teaches Claude Code to build an
agent on gbot the way the [Programmer's Manual](docs/PROGRAMMERS_MANUAL.md) describes: you describe the agent, and
Claude Code asks for what it is missing, then builds it as a package under `examples/`, running offline before it runs
live, with an eval suite and a test, and stops at a pull request.

The plugin holds one skill, [build-gbot-agent](skills/build-gbot-agent/SKILL.md):

| Part | What it gives Claude Code |
| --- | --- |
| [SKILL.md](skills/build-gbot-agent/SKILL.md) | The method in seven steps, from reading the right docs to a live run, plus the facts that are easy to get wrong |
| [template/](skills/build-gbot-agent/template) | A small working agent to start from (agent, config, offline program, eval suite with a scripted model), tested in CI |
| [references/examples.md](skills/build-gbot-agent/references/examples.md) | The example and manual section to follow for each feature |

To use it:

1. Clone gbot and run `pnpm install`, as in [Getting started](#getting-started). Your agent lives in this checkout.
2. Install the plugin once. In Claude Code, run:

   ```text
   /plugin install gbot --marketplace marcoeg/gbot
   ```

   Claude Code needs read access to the repository on GitHub. `/plugin update gbot` picks up later versions.

3. Start Claude Code in your gbot checkout, so it can read the docs and examples and picks up [CLAUDE.md](CLAUDE.md),
   the repo's rules for coding agents.
4. Describe your agent, for example:

   ```text
   Build a gbot agent that answers questions about our orders from our REST API and asks me before it issues a refund.
   ```

   The skill starts on its own when you ask for a gbot agent; `/gbot:build-gbot-agent` starts it by name.

Before it writes code, Claude Code asks for anything it is missing from this list, so have the answers ready:

1. **Purpose:** what the agent does and what a good outcome looks like.
2. **Users:** who talks to it, their roles (owner, member or guest), and the channels they use (HTTP, email, Telegram).
3. **Tools and data sources:** the tools it needs, the MCP servers it connects to, and whether it needs a computer
   (a local directory or a Firecracker microVM).
4. **Approvals:** which actions must wait for the owner, such as sending email, publishing or changing records.
5. **Routines:** anything it does on a schedule.
6. **Success:** the eval cases that show it works, including the attacks or mistakes it must refuse.

It works in small steps: the agent and its config first, running offline on the scripted model; then the eval suite;
then a live run with `ANTHROPIC_API_KEY` set (`GBOT_MODEL` picks Sonnet 5.5 instead of the default Haiku 5.5). Ask it
for a pull request when `pnpm check` passes. The manual's
[Building agents with Claude Code](docs/PROGRAMMERS_MANUAL.md#building-agents-with-claude-code) has the details,
including how to work on the plugin itself.

## Keeping gbot running after a reboot

`gbot serve`, the Cloudflare Tunnel and the microVMs' network do not come back by themselves after a reboot. Set up
three services once, as [Running gbot on a server](docs/PROGRAMMERS_MANUAL.md#running-gbot-on-a-server) (step 6)
and [On a new machine](docs/PROGRAMMERS_MANUAL.md#on-a-new-machine) (step 9) show in full:

1. Put gbot's secrets in `~/.config/gbot/gbot.env` and the tunnel's token in `~/.config/gbot/tunnel.env`, both mode
   600, as `KEY=value` lines without `export`.
2. Write the two user services from the manual, `~/.config/systemd/user/gbot.service` (with the full path to `node`
   and your `--config` and `--data`) and `~/.config/systemd/user/gbot-tunnel.service`.
3. Stop any gbot and `cloudflared` you started by hand, then run
   `systemctl --user daemon-reload && systemctl --user enable --now gbot gbot-tunnel`.
4. Run `loginctl enable-linger "$USER"` so they start at boot, before anyone logs in.
5. For Firecracker computers, run `infra/firecracker/setup.sh network` once, then install the `gbot-network` system
   service from the manual, which recreates the tap devices and NAT rules at boot (`sudo systemctl enable
   gbot-network`).
6. Check with `systemctl --user status gbot gbot-tunnel` and `curl -s localhost:8080/v1/health`; follow the log with
   `journalctl --user -u gbot -f`.

## Postgres without root

gbot keeps each agent in a SQLite file unless the config sets `postgres` (see
[Postgres storage](docs/PROGRAMMERS_MANUAL.md#postgres-storage)). To run Postgres on a server as your own user, with
no root, no package changes and no system service (how it runs on nucbox):

1. Get the server binaries without installing them system wide, for example with
   [micromamba](https://mamba.readthedocs.io/en/latest/installation/micromamba-installation.html):
   `micromamba create -y -p ~/pg -c conda-forge postgresql=16`. Then `export PATH="$HOME/pg/bin:$PATH"`.
2. Create a cluster that listens only on localhost, on its own port:
   `initdb -D ~/pgdata -U gbot --auth=scram-sha-256 --pwprompt` (choose a password), then add `port = 5433` and
   `listen_addresses = '127.0.0.1'` to `~/pgdata/postgresql.conf`.
3. Start it: `pg_ctl -D ~/pgdata -l ~/pgdata/server.log start`, and create the database:
   `createdb -h 127.0.0.1 -p 5433 -U gbot gbot`.
4. Add the URL to `~/.env` (mode 600): `export GBOT_DATABASE_URL=postgres://gbot:<password>@127.0.0.1:5433/gbot`.
5. In the config: `postgres: { url: process.env.GBOT_DATABASE_URL ?? "" }`, then restart `gbot serve`. Check with
   `pnpm --filter @gbot/example-postgres-agent start` (with `GBOT_DATABASE_URL` set), which prints `using Postgres`.
6. To start it at boot, add a user service like the gbot one,
   `~/.config/systemd/user/gbot-postgres.service`, with `Type=forking`,
   `ExecStart=%h/pg/bin/pg_ctl -D %h/pgdata -l %h/pgdata/server.log start` and
   `ExecStop=%h/pg/bin/pg_ctl -D %h/pgdata stop`, and `After=gbot-postgres.service` in `gbot.service`.

Back up an agent with `pg_dump -h 127.0.0.1 -p 5433 -U gbot --schema=gbot_<agent> gbot > agent.sql`.

## Running agents on a real computer

To give agents a real computer, you need a Linux x86_64 machine with KVM (not macOS, WSL 1 or a container). Prepare
it as described in [On a new machine](docs/PROGRAMMERS_MANUAL.md#on-a-new-machine), then run the examples with
`GBOT_FC=1`:

```bash
infra/firecracker/setup.sh && infra/firecracker/setup.sh desktop
GBOT_FC=1 ANTHROPIC_API_KEY=sk-... pnpm --filter @gbot/example-bugfix-agent start   # Claude fixes a bug in its VM
GBOT_FC=1 ANTHROPIC_API_KEY=sk-... pnpm --filter @gbot/example-signup-agent start   # Claude uses the desktop
```

After a reboot the tap devices are gone and VMs won't boot. To recreate them at boot, install the `gbot-network`
service from [On a new machine](docs/PROGRAMMERS_MANUAL.md#on-a-new-machine) (step 9). Until then, rerun
`infra/firecracker/setup.sh network` after each reboot.

| Runs on | What |
| --- | --- |
| Linux or macOS | `pnpm check`, every example without `GBOT_FC`, `gbot chat`, `gbot serve` with `computer: "local"`, `gbot attach`, `gbot view` (pointed at a VNC server it can reach), the tunnel and the channels |
| Linux x86_64 with KVM | `infra/firecracker/setup.sh`, `firecrackerComputer()`, any example with `GBOT_FC=1`, `GBOT_FC_TEST=1` tests |

## Defining an agent

An agent is a module; a `gbot.config.ts` next to it says how the server runs it. Both import `@gbot/*`, so they live
in a workspace package, such as a copy of [examples/http-api](examples/http-api) under `examples/` with its own package
name (then `pnpm install`):

```typescript
// src/agent.ts
import { defineAgent } from "@gbot/sdk";

export default defineAgent({
	name: "assistant",
	model: { provider: "anthropic", modelId: "claude-haiku-5-5" },
	instructions: "You are a concise background assistant.",
});
```

```typescript
// gbot.config.ts
import { defineConfig } from "@gbot/server";
import agent from "./src/agent.ts";

export default defineConfig({
	agent,
	storage: ".data", // the agent lives in .data/assistant.sqlite
	computer: "local", // or ({ storage }) => firecrackerComputer({ stateDir: storage })
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN },
	routines: [{ name: "briefing", cron: "0 8 * * 1-5", prompt: "Brief me on what changed overnight." }],
});
```

```bash
pnpm gbot serve --config examples/my-agent/gbot.config.ts
curl -s localhost:8080/v1/messages -H "Authorization: Bearer $GBOT_TOKEN" \
  -H 'content-type: application/json' -d '{"text":"What changed overnight?","wait":true}'
```

### Users, other models and MCP

The same config file adds people, providers and MCP servers. A sketch (each part is explained in the manual's
[Users and roles](docs/PROGRAMMERS_MANUAL.md#users-and-roles), [Models](docs/PROGRAMMERS_MANUAL.md#9-models) and
[MCP servers](docs/PROGRAMMERS_MANUAL.md#mcp-servers)):

```typescript
export default defineConfig({
	agent,
	model: { provider: "openai", modelId: "gpt-5.4-mini" }, // or xai, openrouter, anthropic, or a server under providers
	providers: { gpu: { baseUrl: "http://gpu-box:8002/v1", models: [{ id: "qwen3:14b" }] } },
	models: { reviewer: { provider: "gpu", modelId: "qwen3:14b" } }, // a model per job: helpers, compaction, reviewer
	http: { listen: "127.0.0.1:8080", token: process.env.GBOT_TOKEN, publicUrl: "https://gbot.example.com" },
	users: {
		marco: { role: "owner", email: ["marco@example.com"] },
		ann: { role: "member", token: process.env.GBOT_TOKEN_ANN, budget: { dailyUsd: 2 } },
	},
	computerPerUser: "account", // each user a Linux account on the agent's machine; "vm" for a VM each
	mcp: {
		browser: { runOn: "computer", command: "gbot-playwright-mcp", approval: "none" }, // inside the agent's VM
		linear: { url: "https://mcp.linear.app/mcp", oauth: true }, // each user signs in with OAuth
	},
});
```

To host an agent inside your own program instead, open it with `AgentHost.open()` or start the whole server with
`startGbot()`; see the [Programmer's Manual](docs/PROGRAMMERS_MANUAL.md#5-hosting-an-agent).

pi-durable, pi-ai and chord are pinned to exact versions because their APIs change without notice.
