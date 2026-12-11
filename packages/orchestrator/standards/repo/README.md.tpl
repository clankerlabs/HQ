# %%name%%

What this repository is, in one paragraph.

## Layout

```text
apps/<name>/       a program that is deployed on its own
packages/<name>/   a library other units import
```

Each unit holds `src/`, `package.json` and a `tsconfig.json` that extends
`tsconfig.base.json`. Add one with `orchestrator standard new app <name>` or
`orchestrator standard new package <name>`; check the tree with
`orchestrator standard check`.
