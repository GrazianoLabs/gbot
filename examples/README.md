# gbot examples

Each example is a small program you can run. Without `ANTHROPIC_API_KEY` they use pi-ai's faux provider with a
scripted model, so they run offline and in CI. With the key set, the model-backed ones call Claude.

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
| [cli-chat](cli-chat/src/agent.ts) | An agent module for the `gbot chat` CLI | `pnpm --filter @gbot/example-cli-chat start` (or `start:faux` offline) |

`test/examples.test.ts` runs every example in CI (cli-chat with `--faux`) and checks its output, so an example that stops working fails the
build. When you add an example, add a row here, a case there, and a section in the
[Programmer's Manual](../docs/PROGRAMMERS_MANUAL.md).
