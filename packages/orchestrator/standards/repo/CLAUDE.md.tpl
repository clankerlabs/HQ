# CLAUDE.md

Guidance for working in this repository.

## Layout

This repository follows the `repo` standard (`orchestrator standard check`):
programs that are deployed on their own live in `apps/<name>`, libraries other
units import live in `packages/<name>`, and the root holds only the workspace,
the base configs and the pipeline. Anything deliberately different is declared
with a reason in `orchestrator.config.ts` under `standard.exempt`.

## Commands

```bash
pnpm install --frozen-lockfile
pnpm run lint
pnpm run check:types
pnpm test
orchestrator standard check --strict
```

## Rules

- A new program or library starts with `orchestrator standard new app|package <name>`.
- One package manager: pnpm, at the version `package.json` pins. Never commit another manager's lockfile.
- Say here, in one line each, what a person or an agent must not do and why.
