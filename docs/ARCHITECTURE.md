# gbot architecture

gbot is a TypeScript server that runs agents as durable workflows on pi-durable. It owns the database, context,
memory, messaging, scheduling and tool calls, and gives each agent its own sandboxed computer.

The living version of this design, with diagrams, is the
[gbot architecture and scaffold plan](https://claude.ai/artifact/SA4JwM32cY9R2hpv95mtUJ). This file is the in-repo
summary.

## System model

The model follows Lee Robinson's Stanford CS146S lecture
[How always-on agents work](https://www.youtube.com/watch?v=L1OBRtfPS34):

- **Agent:** a definition (model, instructions, tools, routines). gbot stores its choices per conversation in
  pi-durable's `pi.agent` document and installs its code as extensions in the registry. Helpers are subagents in child
  conversations.
- **gbot server:** one pi-durable Harness per agent, plus the router, channels, scheduler, memory and context
  management around it. All state lives here, so any trigger can wake any agent from cold.
- **Agent's computer:** pi-durable's `ExecutionEnv`. Tools call `exec` and file operations on it. It keeps no agent
  state, so it can be stopped when idle and rebuilt at any time.

## Server subsystems

| Subsystem | What it does | Built on |
| --- | --- | --- |
| Durable runtime | Commits, entries, documents, phased tasks, durable sleep, child tasks, restart limits, recovery on open | pi-durable `Harness`, `defineTask`, `defineDoc` |
| Store | One Harness and one SQLite file per agent, since one process owns a storage; Postgres later | pi-durable SQLite storage |
| Agent loop | Generation and tool tasks; submissions with `requestId` dedup; inbox queue while busy | pi-durable built-in tasks, pi-ai models |
| Router | Dedups inbound events, batches rapid messages into one turn, ranks DMs over background events | gbot task feeding `submit()` |
| Messaging | Channel adapters in and out; the agent's only user-facing tool is `send_user` | HTTP and WebSocket first; Slack and email later |
| Scheduling | Cron routines and one-off reminders as sleeping tasks | `sleepUntil` tasks, cron parser |
| Context manager | Stable, ordered prompt sections; long tool output offloaded to files; compaction while cache is warm | pi-durable sections and compaction |
| Memory | Core profile in every prompt, dated logs, searchable notes, Markdown skills | `defineDoc` documents + files on the computer |
| Tool gateway | Approval gates for irreversible actions, shell-command reviewer, secrets kept out of context | `defineTool`, `beforeTool` / `afterTool` hooks |
| API | Create agents, send input, stream a conversation, approve drafts, inspect the task graph | Hono on Node 22 |

## Trajectory export (NeMo Gym rollouts)

Optional, per agent: each run is written as one line of
[NeMo Gym](https://github.com/NVIDIA-NeMo/Gym) rollout JSONL, the format `gym eval run` produces.

| Field | Content |
| --- | --- |
| `responses_create_params` | OpenAI Responses API request: `input`, `instructions`, `tools`, `model`, sampling settings |
| `response` | Responses API response with ordered `output` items: `reasoning`, `message`, `function_call`, `function_call_output` |
| `reward` | From the agent's optional reward function; `null` when none is set |
| `agent_ref` | `{ "type": "responses_api_agents", "name": "<agent>" }` |
| `_ng_task_index`, `_ng_rollout_index` | Set when the run came from a task set |
| `gbot` | Conversation id, run id, trigger kind, timestamps |
| Token fields | `prompt_token_ids`, `generation_token_ids`, `generation_log_probs`, only when the model server returns them |

A durable export task builds each line from the stored transcript after the run settles, keyed by run id, so a crash
never drops or duplicates a line. A CLI rebuilds rollouts for past runs.

## Evaluation

1. **Eval suites and runner:** run an agent over NeMo Gym input JSONL in fresh conversations and clean computers;
   write rollouts plus aggregate metrics (mean reward, pass@k).
2. **Graders:** exact match, regex, JSON schema, tool-call assertions, state checks on the computer, LLM-as-judge
   rubrics, and NeMo Gym resources servers through `/verify`.
3. **Simulated world:** fake clock for routines, simulated users, mocked connectors, policy-answered approvals.
4. **NeMo Gym agent endpoint:** expose `/run` so Gym can drive gbot agents for benchmarks and RL.
5. **Online evaluation:** score a sample of live runs; turn approvals, rejections and edits into rewards.
6. **Regression gates and experiments:** compare agent versions on a suite; fail CI on drops; A/B live variants.
7. **Durability evals:** kill the process at random commits and check the outcome is unchanged and no side effect ran
   twice.
8. **Trajectory metrics:** turns, tool calls, errors, tokens, cost, cache hit rate, compactions, latency, restarts.

## Milestones

1. **Scaffold:** pnpm workspace, three packages, CI with biome, typecheck and vitest. *(this commit)*
2. **Agent on pi-durable:** one Harness per agent on SQLite, a CLI chat; an agent resumes after `kill -9` mid-turn.
3. **Agent's computer:** Docker `ExecutionEnv`, coding tools against it, idle stop and restart.
4. **Server:** Hono API, router feeding submissions, HTTP and WebSocket channel, cron routines as sleeping tasks.
5. **Memory and context:** layered memory, compaction, file offload, approval gates, NeMo Gym rollout export.
6. **Hardening:** Postgres storage, subagents, shell-command reviewer, telemetry, optional Firecracker computer.
7. **Evaluation:** eval runner, graders, simulated world; then the Gym agent endpoint and online evaluation.
