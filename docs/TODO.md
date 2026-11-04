# TODO

Ideas we have agreed are worth doing, not yet scheduled. Each entry says what is missing today and a sketch of the
change.

## Agent-to-agent messaging

**Today.** One gbot server can host several agents (`agents: [...]`), but each is isolated: its own storage,
conversation, computer, email address and Telegram bot. No tool lets one agent message another. What exists:

- **Helpers**: an agent starts sub-agents with its `helper` tool and talks to them (`start`, `send`, `wait`). They are
  its own workers, in its own storage, not peer agents.
- **Shared systems**: agents can work from the same systems of record through MCP, but they do not talk to each other.
- **Workarounds**: an agent can email another agent's address, or call its HTTP API from a custom tool. The receiving
  agent accepts only its owners and users by default, so the sender must be allowed explicitly.

**Proposal.** A `message_agent` tool for agents on the same server, built like the rest of gbot:

- **Durable**: a message is stored in the receiver's storage before the call returns and survives restarts of either
  side; the receiver handles it as an input like any other (router, batching, its own conversation for that sender).
- **Permissioned**: the config says which agent may talk to which (for example `talksTo: ["researcher"]` per agent, or
  a role for the sending agent among the receiver's users), and which of the receiver's tools such a turn may use.
- **Audited**: every exchange appears in both agents' transcripts and in telemetry, with cost, and in rollout exports
  with the sending agent named (`gbot.user` or a new `gbot.from_agent`).
- **Reply modes**: wait for the answer (`wait: true`), or let it arrive later as a message that starts with
  `[agent <name> replied]`, as helper answers do.
- **Safety**: loop and fan-out limits (a hop count and a per-turn budget), the receiver's approvals still apply, and
  replies from another agent are treated as data, not as owner instructions.

**Scope.** One pull request: the tool and config, router changes, transcript and export fields, an example under
`examples/` (two agents on one server, offline with the faux model) with its row in `examples/README.md` and a case in
`test/examples.test.ts`, and a Programmer's Manual section. Agents on different servers (over HTTP) are a later step.

## NeMo Gym episode sessions (agent server against a third-party resources server)

**Today.** `POST /v1/agents/<name>/gym/run` runs a Gym input line on a fresh copy of the agent, with the agent's own
tools, and passes the result to the resources server's `/verify`. That fits worlds whose state lives in gbot's
simulated world. It does not fit a NeMo Gym resources server that keeps per-episode state behind its own tools, such
as a Workplace Assistant-style world or the Galaxy Dynamics reference world.

**Proposal.** Let gbot act as a Gym agent server for such worlds:

- **Episode lifecycle**: call the resources server's `seed_session` before the first turn and pass its session to
  every tool call and to `/verify`, so the reward judges the episode's end state.
- **Tools from the world**: take the tools the resources server offers (HTTP routes or MCP), bound to the episode's
  session, either in place of or next to the agent's own; the config chooses (`gym.tools: "world" | "agent" | "both"`).
- **Tool errors** go back to the model as results, so it can correct itself, as Gym's environments expect.
- **Rollouts** keep the session id, so `gbot export --rlvr` and reward groups work on these episodes unchanged.

**Scope.** One pull request: the config, the session handling in the Gym endpoint and the eval runner, a stand-in
resources server with session state in an offline example, and a Programmer's Manual section. A live test against a
real NeMo Gym resources server (pinned version) follows on genai.
