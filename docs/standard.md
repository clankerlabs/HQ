---
title: The repository standard
description: One layout for every repository you build with HQ, a declaration of what is deliberately different, and a command that checks the tree.
---

# The repository standard

Twenty repositories that each invent their own layout cost a new engineer a week in each. The
standard is one agreed shape, shipped with the engine and versioned with it: where deployable
programs live, where shared libraries live, what the root holds and what a unit contains. You
declare it once in `orchestrator.config.ts`, and `hq standard check` tells you where the
tree differs.

It checks structure, not tools: it does not care which package manager, bundler or test runner a
unit uses.

## The `repo` standard

```text
apps/<name>/        a program that is deployed on its own
  src/  package.json  tsconfig.json
packages/<name>/    a library other units import
  src/  package.json  tsconfig.json
package.json        the root, with the package manager pinned in `packageManager`
pnpm-workspace.yaml the workspace: apps/* and packages/*
pnpm-lock.yaml      the one lockfile
tsconfig.base.json  the one base every unit's tsconfig extends
README.md  .gitignore  CLAUDE.md or AGENTS.md
.github/workflows/ci.yml
```

Build output and caches are checked like everything else: a gitignored folder at the root is an error, because a build writes inside the unit that makes it (`apps/<name>/dist`, an app's `web-build`). Three root folders are tool folders the standard names and allows (`.local` for scratch space, `.expo` for the Expo CLI's cache, `.factory` for the engine's own checkout in a pipeline); `node_modules` is installed tooling and is not checked. Folders that are not units stay where they are: `docs`, `scripts`, `examples`, `images`, `deploy`,
`migrations`, `tests`, `e2e`, `schema`, `public`, `hosts`, `workspace` and `replicas` (the manifests and templates of the
replicas a repository publishes).

| Rule                   | Level | What it checks                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `root-required`        | fix   | The root files above exist.                                                                                                                                                                                                                                                                                                                                         |
| `root-gitignore`       | warn  | `.gitignore` lists `node_modules`.                                                                                                                                                                                                                                                                                                                                  |
| `workspaces`           | fix   | Every dependency a unit declares is installed by one lockfile: the unit is a workspace member (`pnpm-workspace.yaml` lists `apps/*` or `packages/*`), a standalone unit with its own lockfile, workspace file and pin, or it names only what the root `package.json` declares too.                                                                                  |
| `package-manager`      | fix   | One package manager: `packageManager` pins an exact `pnpm` version, the lockfile is `pnpm-lock.yaml`, and no other manager's lockfile exists at the root or in a unit.                                                                                                                                                                                              |
| `unit-location`        | fix   | No folder at the root holds a `package.json` or `tsconfig.json` outside `apps/` and `packages/`.                                                                                                                                                                                                                                                                    |
| `root-folder`          | warn  | No root folder is unknown to the standard: code goes under `apps/` or `packages/`.                                                                                                                                                                                                                                                                                  |
| `unit-contract`        | fix   | Each unit holds `package.json` and `src`.                                                                                                                                                                                                                                                                                                                           |
| `unit-tsconfig`        | fix   | A unit with TypeScript holds a `tsconfig.json` that extends the root's `tsconfig.base.json`.                                                                                                                                                                                                                                                                        |
| `unit-name`            | warn  | Unit folders are lowercase words joined by dashes.                                                                                                                                                                                                                                                                                                                  |
| `dev-tools`            | fix   | A dev tool the standard names is pinned at its exact version in the root `devDependencies`, has its root script, and its configuration file is there. The generic `repo` standard names none; a set you supply (`hq-repo`: `knip`, `oxlint` and `varlock`) names the tools every repository of the house shares, so one edit there moves them all at the next sync. |
| `managed-file`         | fix   | A file the engine owns is the engine's bytes: `.github/scripts/read-orchestrator-secret.mjs`, the reader of the orchestrator's store that runs before the engine can be checked out, is the same file in every repository. A repository without it is not asked to add one.                                                                                         |
| `rendered-file`        | fix   | A file a set renders (`rendered` in the set) is its render byte for byte: the template filled with the repository's `standard.values`, under a header naming the set, its version and the template's digest. Missing, hand-edited, or a value that is unknown, of the wrong type or unset are findings. A path under `standard.own` is the repository's.            |
| `stale-own`            | warn  | A path under `standard.own` that the set does not render, or that equals its render again: the entry excuses nothing.                                                                                                                                                                                                                                               |
| `workflow-pin`         | fix   | Every `uses:` of a workflow or composite action is a 40-character commit (a `docker://` image a digest); a local `uses:` stays inside the repository or `.factory/`.                                                                                                                                                                                                |
| `workflow-permissions` | fix   | A workflow declares top-level `permissions` at read or none; a job widens it by naming a scope, never `write-all`.                                                                                                                                                                                                                                                  |
| `workflow-trigger`     | fix   | No workflow runs on `pull_request_target`.                                                                                                                                                                                                                                                                                                                          |
| `workflow-secrets`     | fix   | A workflow reads only the secrets the set allows (`secretsAllowed`) and `GITHUB_TOKEN`; no `secrets: inherit`.                                                                                                                                                                                                                                                      |
| `workflow-injection`   | fix   | Text an outsider writes (`github.event` titles and bodies, refs, `inputs`) never goes inside a `run:`; it travels through `env:`.                                                                                                                                                                                                                                   |
| `workflow-concurrency` | fix   | A workflow that applies or publishes holds a `concurrency` group that never cancels a run in flight.                                                                                                                                                                                                                                                                |

## Declare it

In `orchestrator.config.ts`:

```ts
export default orchestrator.app({
  name: "my-app",
  stages: { production: {} },
  standard: {
    profile: "repo",
    exempt: [
      {
        path: "legacy-api",
        reason: "keeps its own lockfile until its migration ends",
      },
    ],
  },
  run(ctx) {
    /* … */
  },
});
```

An exemption names a path (`legacy-api`, or `tools/*` for every folder under `tools`), carries a
reason, and can be limited to one rule (`rule: "root-folder"`). The reason is required: an
exception nobody can explain is a finding. An exemption that excuses nothing is reported too, so
the list shrinks as the tree is fixed.

`version` is optional; it names the standard's version you read last. When the engine ships a newer one,
the check says so and you decide when to move. Version 3 added `managed-file`; `dev-tools` is checked only where a standard names a tool.

## One package manager

The standard's package manager is `pnpm`, and the `package-manager` rule holds a repository to it:

- the root `package.json` pins one exact version in `packageManager`, and every machine gets that
  version through `corepack`, which ships with Node (`corepack enable pnpm` once);
- the lockfile is `pnpm-lock.yaml`; a `package-lock.json`, `yarn.lock` or `bun.lock` anywhere is a
  finding;
- settings live in `pnpm-workspace.yaml` and nowhere else: the member list, held versions
  (`overrides`), registry retries (`fetchRetries`, `fetchTimeout`) and the install scripts that may
  run (`onlyBuiltDependencies`). A dependency's install script does not run unless it is listed.

A unit that must install on its own (a program with its own lockfile) is a workspace root of its
own: it carries its own `pnpm-workspace.yaml`, `pnpm-lock.yaml` and `packageManager`. Without its
own workspace file, an install run inside the unit installs the root instead.

Commands: `pnpm install --frozen-lockfile` in a pipeline, `pnpm add` and `pnpm remove` to change
dependencies, `pnpm exec <tool>` for a tool the repository declares, `pnpm dlx <package>` for a
one-off. Arguments after a script name go straight to the script: `pnpm run test --watch`, with no
`--` in between.

## Start with it

```sh
hq init --profile repo --ref <release commit>   # a new repository
hq standard new app web                              # a program under apps/
hq standard new package core                         # a library under packages/
hq standard sync --write                             # the root files an existing repository lacks
```

`init --profile repo` writes the root files, a config that declares the standard and the rendered CI;
the result passes `standard check --strict` untouched. `standard sync` creates a missing
file and never overwrites one of yours, so it is safe to run again. The one exception is a file the
engine owns (`managed-file`): where a repository already holds one that differs, `sync --write`
refreshes it to the engine's copy and says so; it never adds one a repository does not hold.

## A set of your own

The engine's `repo` is one standard. A replica, or one repository, can ship a set of
its own: a folder holding `<name>.json` files and their templates. A standard there may
`extends` another and state only what differs:

```json
{
  "id": "house",
  "extends": "repo",
  "version": 1,
  "files": [
    {
      "path": ".prettierrc",
      "template": "house/prettierrc.tpl",
      "why": "one formatter"
    }
  ],
  "managed": [
    {
      "path": "scripts/check-lockfile-registry.ts",
      "template": "house/check-lockfile-registry.ts.tpl",
      "why": "the same bytes in every repository"
    }
  ],
  "unitFiles": [
    { "path": "package.json", "template": "house/unit-package.json.tpl" }
  ],
  "rules": { "root-gitignore": "error" }
}
```

Lists are added to the base's (an entry with the same `path` replaces the base's, so a set's
`unitFiles` can write the `package.json` a new unit starts with: the dependencies every unit of
yours shares, pinned the way your pipeline pins them); `rules` and scalars override;
`packageManager` replaces the whole block. Templates are read from the set's folder, the base's
from the base's.

Where a standard is looked for, first match wins:

1. `--standards <dir>` on any `standard` verb or `init`, or `ORCHESTRATOR_STANDARDS_DIR`;
2. the repository's own declaration, `standard: { profile: "house", source: "<folder>" }`: a folder
   of the repository, or one a dependency carries (`node_modules/<package>/standards`);
3. the folders the engine's `replica.json` names (`standardSets`);
4. the engine's own `repo`.

`hq init --profile house --standards <dir>` starts a repository on it, the same way
`--profile repo` does. `hq doctor --fleet` reads a repository's files through the
host's API and cannot reach a `source` folder: it checks the repository against the engine's own
standard of that name and says so; run `standard check` in the repository for the set's verdict.

## Bring an existing repository to it

```sh
hq standard adopt
```

prints a plan and changes nothing: the files to add, every folder at the root with a `git mv` line
for each place it could go and how many other files mention it, and the edits a person makes. Move
what can move; for what cannot yet, add an exemption with its reason and drop it when the folder
moves. `hq doctor --dir .` reports the standard beside its other checks.

## Your HQ

Your HQ, your own copy of the `hq` repository, holds the fleet file (`.hq/factory.yml`) in its `.hq/` folder: a coding agent started
there works on every repository the file lists. Having an HQ is a fact, not a profile, so one more rule holds
for it, on top of the profile it declares or with none declared:

| Rule        | Level | What it checks                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hq-skills` | fix   | `.hq/AGENTS.md` exists and names `factory.yml`, `pnpm hq fleet list`, `.agents/skills/setup/SKILL.md` and `<name>/AGENTS.md`. The repository's own rules file (its `CLAUDE.md` when both files exist) names `.hq/AGENTS.md`. Every folder under `.hq/.agents/skills` holds a `SKILL.md` of at most 200 lines whose frontmatter is `name` (the folder's name) and `description`, and nothing else. A default skill, or `.hq/.agents/worker.md`, is the engine's copy. |

`hq init fleet` lays these files down beside the fleet file. `hq standard sync --write` adds
what is missing and refreshes the default skills and `.agents/worker.md`: they are the engine's own files, the
same in every HQ, read from the engine's checkout. Nothing else is overwritten, and the repository's own files
are never edited. `.hq/AGENTS.md` is yours to
edit, and a skill of your own is a new folder beside the default ones. An exemption works as for any rule
(`rule: "hq-skills"`, a path and a reason). A fleet entry read with `hq doctor --fleet` is not judged
by this rule, because it reads the files themselves: run `hq standard check` in the HQ's repository.

## The pipeline

A set renders the repository's own workflow files (`rendered`, in the set): `ci.yml` always, `deploy.yml` and
`infra.yml` when the value `deploy` is `true`, `drift.yml` when `drift` is `true`, `previews.yml` when `previews` is
`true`, `images.yml` when `images` is `true` and `npm.yml` when `publish` is `true`. `replicas.yml` is the one file that follows no value: it is rendered
when the config declares at least one replica (`replicas` in `orchestrator.config.ts`), with one job per replica named
after it, run on a release tag (or, with `replicasOnTag: false`, only when a workflow of the repository dispatches it); a repository that declares none has no such file. Each is a copy of a template of the
set, filled with the repository's `standard.values`, under a header naming the set, its version and the template. The steps are the engine's composite
actions (`.github/actions/`), run from a checkout of the engine at ONE commit (`engineRef`, moved by
`hq fleet bump`); nothing is called across repositories, so a private engine needs no setting on its side.

| Value                                                                                                               | What it is                                                                                                                                                                                                                                                                                                 | Default                       |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `engineRef`                                                                                                         | the engine commit the pipelines check out and run                                                                                                                                                                                                                                                          | required                      |
| `ciCommands`                                                                                                        | the package scripts the CI runs, comma-separated                                                                                                                                                                                                                                                           | `lint,knip,check:types,test`  |
| `deploy`                                                                                                            | render `deploy.yml` and `infra.yml`                                                                                                                                                                                                                                                                        | `false`                       |
| `deployCron`                                                                                                        | release on this timer (cron, UTC) instead of on every push ([Release on a timer](release-pipeline.md#release-on-a-timer))                                                                                                                                                                                  | empty (every push)            |
| `stage`                                                                                                             | the stage a run on the production branch releases                                                                                                                                                                                                                                                          | `production`                  |
| `stateAccount`                                                                                                      | the account that holds the stage state, when the config does not name it                                                                                                                                                                                                                                   | empty                         |
| `buildCommand`, `workersCommand`, `runtimeCommand`, `smokeCommand`                                                  | the steps of a release after the infrastructure                                                                                                                                                                                                                                                            | empty (the step is left out)  |
| `engineSelf`                                                                                                        | the repository IS the engine (a copy or a fork of it, under any owner or name): the pipelines check the engine out of the repository they run in, at the commit they run on, and `engineRef` is not needed                                                                                                 | `false`                       |
| `drift`, `driftStages`, `driftCron`                                                                                 | check the stages for drift (`drift.yml`): which ones, and the cron (UTC; empty: by hand only)                                                                                                                                                                                                              | `false`, `production`, weekly |
| `previews`, `previewsCron`, `previewsRemove`                                                                        | expire the previews (`previews.yml`): the cron (UTC; empty: by hand only), and whether a run removes the expired ones or only lists them                                                                                                                                                                   | `false`, empty, `false`       |
| `images`, `imagesNamespace`                                                                                         | build the HQ's own `factory-base` and `factory-gateway` images from the engine at its pin (`images.yml`) and push them to a registry namespace on `ghcr.io`, private unless the package says otherwise; empty namespace: `ghcr.io/<owner>`. The repository variable `IMAGES_NAMESPACE` wins over the value | `false`, empty                |
| `publish`, `publishPackage`, `publishDir`, `publishCopy`, `publishCommands`, `publishTokenApp`, `publishTokenStage` | publish a command-line package to the npm registry (`npm.yml`): its name and folder, the public copy it is released from at a tag (empty: this tree), the root scripts that build and test it first, and the host whose store holds a first publish's token (empty: trusted publishing only)               | `false`, empty                |
| `replicasOnTag`                                                                                                     | whether `replicas.yml` starts by itself on a release tag; `false` for a repository whose release workflow cuts its own tags and starts `replicas.yml` once the release is verified (a tag pushed with a workflow's own token starts nothing, a dispatch made with it does)                                 | `true`                        |
| `stateSecret`                                                                                                       | the name of the repository secret that holds the state token: the pipelines read `secrets.<name>` and hand it to the engine as `REPLICATOR_STATE_TOKEN`                                                                                                                                                    | `REPLICATOR_STATE_TOKEN`      |
| `environment`                                                                                                       | the GitHub environment the jobs that hold `REPLICATOR_STATE_TOKEN` run in (limit it to the production branch; [Pull requests](release-pipeline.md#pull-requests))                                                                                                                                          | empty                         |
| `idToken`                                                                                                           | whether the jobs that run a stage may ask GitHub for the run's own identity token, which a Terraform folder signs in to its cloud with ([Signing in to the cloud](environments.md#signing-in-to-the-cloud))                                                                                                | `false`                       |
| `hostApp`, `hostStage`, `hostAccount`                                                                               | a GitHub App kept in a host store whose token reads a private engine (needs the `checkout-toolkit` action, which `hq-repo` manages)                                                                                                                                                                        | empty                         |

`infra.yml` is started by hand from the default branch and offers three actions: `diff` plans a stage and changes
nothing, `remove` deletes a stage that is not protected (the stage's buckets are emptied first; a preview needs no
confirmation, any other stage needs the typed text `remove <stage>`), and `unlock` clears a stale state lock after a run
was killed (it needs the typed text `unlock <stage>`).

A host and its pods are the one thing a set does not render: the host owner's workflow calls the engine's reusable
workflow `orchestrator-deploy.yml` at a pinned commit ([the quickstart](quickstart.md#3-the-workflow--one-job-that-calls-the-reusable-workflow),
[Hosts and pods](release-pipeline.md#hosts-and-pods)). `hq init workflow` writes it once, pinned; it is the owner's after that. It never releases a repository, so there is no second way to
run a repository's pipelines.

The CI is one job named `CI passed`: the single status a branch rule or a deploy waits for. The production
branch is the set's convention (`conventions.productionBranch`). The three ways to differ are in "Change a default":
set a value, layer a set that replaces a template of the same `path`, or take the file over with `standard.own` and a reason.
Every workflow of the repository, rendered or its own, is held to the `workflow-*` rules.

### Change a default

```ts
standard: {
  profile: "repo",
  values: { engineRef: "<40-character commit>", deploy: true, buildCommand: "pnpm run build" },
  own: [{ path: ".github/workflows/infra.yml", reason: "also runs the weekly drift check" }],
},
```

`hq standard sync --write` renders again after a value or a pin changes; `standard check` fails a rendered file
that was edited by hand and warns (`stale-own`) when a taken-over file already matches its render.

## Check it

```sh
hq standard check
hq standard check --strict --json
```

Run it in your pipeline with `--strict` and a layout change that breaks the standard fails the
change that made it. The full list of options is in [The command line](cli.md#standard-check).

## Across a fleet

```sh
hq doctor --fleet .hq/factory.yml
```

Each repository of the fleet that declares a standard gets one `layout` line, read at its pinned
ref through the host's API: the commit's file listing, and the text of the few files a rule reads
(the root `package.json` and `.gitignore`, each unit's `package.json` and `tsconfig.json`). Nothing
is cloned, and it is the same check `standard check` runs in a checkout, so the fleet's report and
a repository's own agree. A repository that declares no standard is listed as not checked. A
declaration the fleet cannot read from the file's text (a computed value) and a listing the host
cut short are warnings that name the repository: run `standard check` there.
