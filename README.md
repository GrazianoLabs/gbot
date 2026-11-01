# gbot

gbot is a server for durable, always-on AI agents. Agents are durable workflows built on
[pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable): every model turn, tool call and piece
of state is committed to storage before anything is shown, so a killed process picks up where it stopped.

The system has three parts:

- **Agent:** a TypeScript definition (model, instructions, tools, routines) written with `@gbot/sdk`.
- **gbot server:** hosts each agent on its own pi-durable Harness and owns the database, context, memory, messaging,
  scheduling and tool calls (`@gbot/server`).
- **Agent's computer:** a sandbox the agent's tools reach through pi-durable's `ExecutionEnv` (`@gbot/computer`). It
  holds no agent state, so it can be stopped when idle and rebuilt at any time.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design and milestones.

> Status: milestone 1 (scaffold). The API will change.

## Layout

| Path | Package | What it holds |
| --- | --- | --- |
| `packages/sdk` | `@gbot/sdk` | `defineAgent()`; compiles an agent to pi-durable agent choices and extensions |
| `packages/computer` | `@gbot/computer` | Execution environments; `localComputer()` for development |
| `packages/server` | `@gbot/server` | `AgentHost`: one agent on one Harness, with recovery on open |
| `examples/hello-agent` | | Asks a durable agent one question |

## Getting started

Requires Node.js 22.19 or later and pnpm 10.

```bash
pnpm install
pnpm check          # biome, typecheck, tests
pnpm hello          # faux model; set ANTHROPIC_API_KEY to use Claude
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
