# gbot: notes for coding agents

gbot is a TypeScript server for durable, always-on agents built on pi-durable. Design: `docs/ARCHITECTURE.md`.
User guide: `docs/PROGRAMMERS_MANUAL.md`.
Ergo, the self-improving agent built on gbot, lives in its own repository (github.com/marcoeg/ergo), which pins gbot as a
submodule; a change to a library API Ergo uses needs a matching Ergo pull request after this one merges.

## Rules

- **Keep the docs current.** Every change to a public API or feature updates `docs/PROGRAMMERS_MANUAL.md` and adds or
  updates a runnable example under `examples/` in the same pull request. Each example gets a row in
  `examples/README.md` and a case in `test/examples.test.ts`.
- Examples must run offline: use pi-ai's faux provider when `ANTHROPIC_API_KEY` is not set.
- Run `pnpm check` (biome, tsc, vitest) before pushing.
- gbot has one version (root, `packages/sdk`, `packages/server`, `packages/computer`; examples stay `0.0.0`). Add
  each user-visible change to `## Unreleased` in `CHANGELOG.md`. A release bumps all four `package.json` files together
  and renames the section; on merge, `.github/workflows/release.yml` tags the commit `v<version>` and publishes the
  release from that section (cloud sessions cannot push tags). Before 1.0, a breaking change bumps the minor version.
- Every source file (`.ts`, `.js`, `.mjs`, `.py`, `.sh`, `.html`, the desktop image's scripts, and config files that
  take comments: `.yml`, `.service`, `.socket`, `.desktop`, `.jsonc`, `.gitignore`, `pnpm-workspace.yaml`,
  `versions.env`) starts with the comment `Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0` (after a
  shebang); `test/release.test.ts` checks it. gbot is licensed under Apache 2.0 (`LICENSE`, `NOTICE`). Never a
  third-party file, which keeps its own copyright (today only Unsloth's Qwen3.5 chat template); name such files in
  `NOTICE`.
- A release also ships the library alone (`node scripts/release.ts`: compiled package tarballs, Firecracker setup,
  docs bundle). The docs bundle drops `<!-- repo-only -->` ... `<!-- /repo-only -->` blocks, `Example:` paragraphs
  and links outside the bundled docs: wrap new manual text about examples, training scripts or the checkout in
  those markers. The manual's "Starter agent" is the skill's `template/` verbatim; a release updates the version in
  the manual's "Installing a release", the starter's `package.json` and `docs/LIBRARY.md`.
- `skills/build-gbot-agent/` is the Claude Code skill outside developers use to build agents on gbot, shipped as the
  `gbot` plugin (`.claude-plugin/`). When a change alters how an agent is defined, configured, run or tested, update
  its `SKILL.md`, `references/examples.md` and `template/` in the same pull request. `test/skill-template.test.ts`
  runs the template as an example. The library release ships its own version of the skill, `docs/library-skill/`
  (`SKILL.md`, `features.md`), packed with the manual and the starter agent as `gbot-skill-<version>.tar.gz`: keep it
  in step too, with no references to the repository. Load the plugin from the checkout with `claude --plugin-dir .`, and check it with
  `claude plugin validate .`.

## Facts that are easy to get wrong

- pi-durable, pi-ai, chord, pi-env and pi-telemetry are pinned to 1.7.0. Read the README, CHANGELOG and `.d.ts` files
  in `node_modules`, not GitHub `main`, which is ahead of the release. Since 1.5.0 tool schemas are any JSON Schema:
  gbot keeps building them with `typebox`; upstream's own tools use `@earendil-works/pi-schema`. Both work.
- Since 1.5.0, `Conversation.viewState()` is gone: read the active transcript with `conversation.context(ctx)`, or
  follow it with `conversation.watch(ctx)`. A database written by 1.5.0 or later cannot be opened by 1.4.0.
- Source runs directly under Node 22 type stripping. Import local files with `.ts` extensions. There is no build step,
  except `scripts/release.ts`, which compiles the packages to `dist/` for the release (Node does not strip types under
  `node_modules`). Code that names its own files at run time must work as `.ts` and `.js` (see `eval-chaos.ts`).
- One process owns a storage. A gbot server hosts one agent or several (`agents: [...]`), one SQLite file each.
- Decisions so far: Anthropic models only; channels are HTTP, then email (SendGrid) and Telegram (webhooks); the
  agent's computer is a Firecracker microVM (needs Linux with KVM). The Firecracker host is `nucbox`, a machine on
  Marco's LAN.
