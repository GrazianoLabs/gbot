# gbot 0.5.2

gbot is a library and server for durable, always-on AI agents: each step is committed to storage before anything is
shown, so a killed process resumes where it stopped. An agent gets a model, tools, memory, routines, approvals,
channels (HTTP, email, Telegram), an evaluation harness, and a computer of its own (a local directory, or a Firecracker
microVM on a Linux host with KVM).

Copyright (c) 2026 Graziano Labs Corp. Licensed under the Apache License, Version 2.0: see `LICENSE` and `NOTICE`.

## What is in this release

| File | What it is |
| --- | --- |
| `gbot-sdk-0.5.2.tgz` | `@gbot/sdk`: define an agent (model, instructions, tools, durable tasks) |
| `gbot-server-0.5.2.tgz` | `@gbot/server`: host agents, the `gbot` command (`serve`, `chat`, `attach`, `view`, `export`, `eval`), the dashboard |
| `gbot-computer-0.5.2.tgz` | `@gbot/computer`: the agent's computer, local or a Firecracker microVM |
| `gbot-firecracker-0.5.2.tar.gz` | `setup.sh` for a Firecracker host and the desktop image's files |
| `gbot-docs-0.5.2.tar.gz` | This README, the [Programmer's Manual](PROGRAMMERS_MANUAL.md), the [architecture](ARCHITECTURE.md) and the [changelog](../CHANGELOG.md) |
| `gbot-skill-0.5.2.tar.gz` | `build-gbot-agent/`, a Claude Code skill for building agents in your project; see [A skill for coding agents](PROGRAMMERS_MANUAL.md#a-skill-for-coding-agents) |
| `SHA256SUMS` | Checksums of the files above |

The packages are compiled to JavaScript with type declarations, and need Node.js 22.19 or later. They are not on a
package registry: a project installs them from the files.

## Getting started

1. Read [Installing a release](PROGRAMMERS_MANUAL.md#installing-a-release) in the manual: it puts the three package
   files in your project's `vendor/` directory and installs them with npm.
2. Copy the [starter agent](PROGRAMMERS_MANUAL.md#starter-agent): an order desk with one tool, a config, a program
   that runs it end to end, and an eval suite. It runs offline on a scripted model, then on Claude with
   `ANTHROPIC_API_KEY`.
3. Read [Concepts](PROGRAMMERS_MANUAL.md#3-concepts) and [Durability rules](PROGRAMMERS_MANUAL.md#12-durability-rules)
   before writing tools of your own.
4. To run an agent around the clock, follow [Running gbot on a server](PROGRAMMERS_MANUAL.md#running-gbot-on-a-server).
5. To have Claude Code (or another coding agent that reads skills) build agents for you, unpack
   `gbot-skill-0.5.2.tar.gz` into your project's `.claude/skills/`, as
   [A skill for coding agents](PROGRAMMERS_MANUAL.md#a-skill-for-coding-agents) shows.
6. For the microVM computer, unpack `gbot-firecracker-0.5.2.tar.gz` on a Linux x86_64 host with KVM and follow
   [Setting up the Firecracker host](PROGRAMMERS_MANUAL.md#setting-up-the-firecracker-host), running
   `gbot-firecracker-0.5.2/setup.sh` where the manual says `infra/firecracker/setup.sh`.

Check the files before installing them:

```bash
sha256sum -c SHA256SUMS
```
