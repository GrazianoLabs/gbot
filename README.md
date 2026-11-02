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

> Status: milestones 1 to 3 are done: the scaffold, durable tasks, crash recovery and `gbot chat`, then the agent's
> computer: the Firecracker host setup script, guest images with developer tools and with a desktop and Chrome,
> `firecrackerComputer()`, optionally under Firecracker's jailer, Claude's computer use on that desktop, `gbot view` to
> watch it live, Claude's browser use on Chrome over the DevTools Protocol, and snapshot on idle, which saves the VM
> with its processes and restores it at the next tool call. Milestone 4 (server and channels) is next. The API will
> change.

## Layout

| Path | Package | What it holds |
| --- | --- | --- |
| `packages/sdk` | `@gbot/sdk` | `defineAgent()`; compiles an agent to pi-durable agent choices and extensions |
| `packages/computer` | `@gbot/computer` | The agent's computer: `firecrackerComputer()` (snapshot on idle, optional jailer), `localComputer()` and `testVm()` for development; `computerUse()` and `browserUse()` with `desktopBrowser()` and `cdpBrowser()` |
| `packages/server` | `@gbot/server` | `AgentHost`: one agent on one Harness, with recovery on open; `startGbot()`: one or more agents with their router, routines, email and Telegram channels and the HTTP API; `startViewServer()`; the `gbot serve`, `gbot chat` and `gbot view` CLI |
| `examples/` | | Runnable examples; see [examples/README.md](examples/README.md) |
| `infra/firecracker` | | `setup.sh` prepares a KVM host to run the agent's microVMs; `gbot-jail`, the jailer's root helper |

## Getting started

Requires Node.js 22.19 or later and pnpm 10.

```bash
pnpm install
pnpm check          # biome, typecheck, tests (including every example)
pnpm hello          # faux model; set ANTHROPIC_API_KEY to use Claude
```

Every example runs offline. To give agents a real computer, prepare a Linux machine with KVM as described in
[On a new machine](docs/PROGRAMMERS_MANUAL.md#on-a-new-machine), then run the examples with `GBOT_FC=1`:

```bash
infra/firecracker/setup.sh && infra/firecracker/setup.sh desktop
GBOT_FC=1 ANTHROPIC_API_KEY=sk-... pnpm --filter @gbot/example-bugfix-agent start   # Claude fixes a bug in its VM
GBOT_FC=1 ANTHROPIC_API_KEY=sk-... pnpm --filter @gbot/example-signup-agent start   # Claude uses the desktop
```

## Defining an agent

```typescript
import { defineAgent } from "@gbot/sdk";
import { AgentHost } from "@gbot/server";
import { localComputer } from "@gbot/computer";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const agent = defineAgent({
	name: "assistant",
	model: { provider: "anthropic", modelId: "claude-opus-5-5" },
	instructions: "You are a concise background assistant.",
});

const host = await AgentHost.open({
	agent,
	storage: await openNodeSqliteStorage(".data/assistant.sqlite"),
	models, // a pi-ai Models with your providers
	env: localComputer({ root: ".data/computers" }),
});
const result = await host.ask("What changed overnight?", { requestId: "brief-2026-11-01" });
```

pi-durable, pi-ai and chord are pinned to exact versions because their APIs change without notice.
