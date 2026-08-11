# RepoBridge

RepoBridge is a desktop application (Tauri 2 + Rust + React) that gives ChatGPT Web
read-only access to your local source-code repositories through a local MCP (Model
Context Protocol) daemon. It scans and indexes repositories on your machine and exposes
a set of MCP tools — listing files, searching code, reading files, tracing dependencies,
and reading git history — so you can ask ChatGPT about your own code without sending it
to the cloud.

## Monorepo layout

```
apps/desktop        Tauri 2 + Rust + React desktop app (later phase)
packages/daemon     Local MCP daemon that serves repository data (later phase)
packages/shared     Shared constants, types, and schemas used across the project
packages/prompts    Shared prompt templates (later phase)
scripts/            Shared build/dev tooling (later phase)
tests/              Integration tests (later phase)
docs/               Project documentation (later phase)
.github/workflows/  CI workflows
```

Only `packages/shared` exists so far; the remaining directories are scaffolded in later
phases.

## Getting started

Requires Node.js >= 20 and pnpm.

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

The root scripts delegate to every workspace package, so they validate the whole
monorepo from a single command.
