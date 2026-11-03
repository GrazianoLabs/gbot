# gbot

gbot is a server for durable, always-on AI agents. Agents are durable workflows built on
[pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable): every model turn, tool call and piece
of state is committed to storage before anything is shown, so a killed process picks up where it stopped.

The system has three parts:

- **Agent:** a TypeScript definition (model, instructions, tools, durable tasks) written with `@gbot/sdk`.
- **gbot server:** hosts one or more agents, each on a pi-durable Harness and owns the database, context, memory, messaging,
  scheduling and tool calls (`@gbot/server`).
- **Agent's computer:** a sandbox the agent's tools reach through pi-durable's `ExecutionEnv` (`@gbot/computer`): a
  Firecracker microVM or a local directory for development. It holds no agent state, so it can be stopped
  when idle and rebuilt at any time.

| Read | For |
| --- | --- |
| [Programmer's Manual](docs/PROGRAMMERS_MANUAL.md) | Building agents on gbot today |
| [Examples](examples/README.md) | Runnable programs, tested in CI |
| [Setting up a Firecracker host](docs/PROGRAMMERS_MANUAL.md#on-a-new-machine) | Preparing a new Linux machine with KVM for the agent's computer |
| [Architecture](docs/ARCHITECTURE.md) | The design, decisions and milestones |

> Status: milestones 1 to 6 are done. Milestones 1 to 3: the scaffold, durable tasks, crash recovery and `gbot chat`,
> then the agent's computer: Firecracker microVMs (optionally under the jailer) with a tools image and a desktop image
> with Chrome, Claude's computer use and browser use, `gbot view` to watch the screen live, and snapshot on idle.
> Milestone 4, the server: `gbot.config.ts`, `gbot serve` with its HTTP and WebSocket API and router, routines and the
> agent's `schedule` tool, email through SendGrid, Telegram, several agents per server, and durable delivery of
> replies. Milestone 5: approval gates, `send_email`, layered memory, compaction and tool-output offload, MCP servers,
> and NeMo Gym rollout export. Milestone 6, hardening: telemetry and budgets, shell-command review, secrets kept out of
> context, helpers, Postgres storage. Milestone 7, evaluation, is under way: eval suites, graders (in any language),
> `gbot eval`, a clean machine per sample, a simulated world with a fake clock and a simulated user, an LLM judge,
> a NeMo Gym verifier, baselines and variants, durability evals, owner feedback as rewards, and a NeMo Gym agent endpoint so far. The API will change.

## Layout

| Path | Package | What it holds |
| --- | --- | --- |
| `packages/sdk` | `@gbot/sdk` | `defineAgent()`; compiles an agent to pi-durable agent choices and extensions |
| `packages/computer` | `@gbot/computer` | The agent's computer: `firecrackerComputer()` (snapshot on idle, optional jailer), `localComputer()` and `testVm()` for development; `computerUse()` and `browserUse()` with `desktopBrowser()` and `cdpBrowser()` |
| `packages/server` | `@gbot/server` | `AgentHost`: one agent on one Harness, with recovery on open; `startGbot()`: one or more agents with their router, routines, email and Telegram channels and the HTTP API; `startViewServer()`; the `gbot serve`, `gbot chat` and `gbot view` CLI |
| `examples/` | | Runnable examples; see [examples/README.md](examples/README.md) |
| `infra/firecracker` | | `setup.sh` prepares a KVM host to run the agent's microVMs; `gbot-jail`, the jailer's root helper |

## Getting started

Requires Node.js 22.19 or later and pnpm 10. Everything except the Firecracker computer runs on Linux or macOS
(CI runs on Linux).

```bash
pnpm install
pnpm check          # biome, typecheck, tests (including every example)
pnpm hello          # faux model; set ANTHROPIC_API_KEY to use Claude
pnpm gbot chat examples/cli-chat/src/agent.ts --faux             # chat in the terminal
pnpm --filter @gbot/example-http-api serve:faux                  # gbot serve: the HTTP and WebSocket API
```

Every example runs offline. To run an agent around the clock, reachable over HTTP, email and Telegram through a
Cloudflare Tunnel, follow [Running gbot on a server](docs/PROGRAMMERS_MANUAL.md#running-gbot-on-a-server).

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

| Runs on | What |
| --- | --- |
| Linux or macOS | `pnpm check`, every example without `GBOT_FC`, `gbot chat`, `gbot serve` with `computer: "local"`, `gbot view` (pointed at a VNC server it can reach), the tunnel and the channels |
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

To host an agent inside your own program instead, open it with `AgentHost.open()` or start the whole server with
`startGbot()`; see the [Programmer's Manual](docs/PROGRAMMERS_MANUAL.md#5-hosting-an-agent).

pi-durable, pi-ai and chord are pinned to exact versions because their APIs change without notice.
