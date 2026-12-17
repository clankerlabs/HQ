---
title: Modular repositories
description: Start a repository with one command, check that its files agree, and move a whole fleet to a new release with one pull request per repository.
---

# Modular repositories

A repository in a fleet owns everything about itself: how its container runs,
what environments it needs and how it ships. The host owner's fleet file only
lists it. This page is the adopter's guide to the three commands that keep
twenty such repositories honest: `hq init` starts one, `orchestrator
doctor` checks one (or all of them), and `hq fleet bump` moves them all
to a new release.

## What a repository owns

| File                              | Says                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `.devcontainer/devcontainer.json` | What a developer container of the repository is (the `customizations.orchestrator` block carries the rest) |
| `orchestrator.config.ts`          | Its environments: stages, sites, names, storage                                                            |
| `worker/index.mjs`                | Optional. The edge Worker's script, when the repository has one                                            |
| `.github/workflows/*.yml`         | Its pipelines, rendered from its standard (`standard.values`) and pinned to one engine commit              |

Everything the orchestrator itself reads is that one file, `orchestrator.config.ts`, at the
repository's root: its environments, the secrets they read (a `secrets` block) and how its
static sites are published (a `static` block). There is no folder and no second file. The two
files that stay outside it stay where the tool that reads them looks: the dev-container file in
`.devcontainer/` (editors open it from there) and the workflows in
`.github/workflows/` (GitHub runs them from there). The host owner's fleet file and host specs
are the host owner's, not a repository's.

Nothing about a repository's inside is written in the fleet file, and the fleet
file is the only place a repository is listed. See [The fleet file](fleet.md)
for the listing and [Environments](environments.md) for the second file.

## Start a repository: `hq init`

In an empty repository:

```sh
hq init --name shop --zone shop.example --profile static-site \
  --account <state account id> --ref <40-character release commit> --release vX.Y.Z
```

| Flag               | Meaning                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--dir <repo>`     | The repository's root. Default: the current folder.                                                                                              |
| `--name <app>`     | The app's name; the state is kept under it. Default: the folder's name, made lowercase and dashed.                                               |
| `--zone <zone>`    | The DNS zone the stages' names live in. Default: a placeholder you must replace.                                                                 |
| `--profile <name>` | What kind of repository: `static-site`, `worker` or `site-and-worker` (below). Without it, the bare config.                                      |
| `--static`         | The same as `--profile static-site`.                                                                                                             |
| `--account <id>`   | The account that holds the state: 32 hex characters. Without it the files carry a placeholder `doctor` refuses.                                  |
| `--ref <sha>`      | The release commit the caller pins. Without it, the release the engine checkout runs; with no release tag there, a placeholder `doctor` refuses. |
| `--release <tag>`  | The release's name, written as a comment beside each pin.                                                                                        |

A profile adds what a kind of repository needs, and every profile declares its secrets in the config:

| Profile           | Adds                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| `static-site`     | a `static` block, and a site (its project and domain) in the environments file                   |
| `worker`          | `worker/index.mjs`, and a Worker with a variable, a secret and a domain in the environments file |
| `site-and-worker` | Both, in one environments file                                                                   |

Complete, tested copies of each are in [Examples](examples.md).

It writes the files above, each from a template, and prints what to do next. It
never overwrites: if any file it would write exists, it writes nothing, lists
every one that exists and exits 1. Delete or move them to scaffold again, or edit
them by hand.

What comes out is accepted by the commands that read it: `hq validate
.devcontainer/devcontainer.json --host <host>` passes, `hq infra diff
--config orchestrator.config.ts --stage staging` runs, and `hq doctor
--dir .` finds the files in agreement once the placeholders are replaced. Replace
`image` in the dev-container file with the image your own build publishes.

The caller it writes is a few lines: a diff you start by hand and a deploy you start by
hand, both only from the default branch. It has no pull request trigger on purpose (see
[No pull request run holds the token](environments.md#no-pull-request-run-holds-the-token)). Its
steps live in the shared workflow, so the caller never carries a copy of them. The only
secret it passes is `REPLICATOR_STATE_TOKEN`.

## Start the next one: `hq repo new`

From the HQ (the one that holds the fleet file), a second or tenth repository starts
with everything the first has:

```sh
hq repo new shop-api              # a dry run: every file, and the change to .hq/factory.yml
hq repo new shop-api --write      # writes ../shop-api and adds the entry
```

The folder `../shop-api` gets what `init --profile repo` writes (the layout, the dev-container
file, the environments file, the CI and release callers), and its own `AGENTS.md`, which points back at
the HQ and carries the standard's rules, with a `CLAUDE.md` that imports it.
`.hq/factory.yml` gains an entry that names the repository, copies who may hold a pod from the
HQ's own entry and grants nothing else. It runs no `git` and creates nothing on the code host;
it prints the commands for the first commit and the new repository. The options are in
[The command line](cli.md#repo-new).

## Check it: `hq doctor`

```sh
hq doctor --dir .                  # one repository, offline
hq doctor --fleet .hq/factory.yml      # every repository of a fleet, read at its pinned ref
hq doctor --dir . --fleet ../fleet/.hq/factory.yml --json
```

For a repository that declares a [standard](standard.md), both forms also report its layout: `--dir` reads
the checkout, `--fleet` reads each repository's file listing at its pinned ref.

Each finding is `ok`, `warn` or `SKEW`; the exit code is 1 on any skew, and with `--strict`
also on any warning (`hq doctor --dir . --strict` is the form for a pull request check).
A finding where two files disagree names both of them, as paths. Every verb's exit codes are in
[The command line](cli.md#exit-codes).

**One repository** (`--dir`, nothing leaves the machine):

- The dev-container file reads as a container, and the environments file loads.
- Every stage a workflow of the repository targets is a stage the environments
  file declares, and the workflow's config path exists.
- The `static` block builds into a valid contract, no two targets publish to one
  project, every target names a project for every environment of the block, and
  the domains it serves are inside a zone the environments file names.
- The state account is the same wherever it is written: the environments file's
  `state.accountId` (which the contract is built with), the workflow's `state_account`, and, if set,
  the account the runner's token belongs to (`ORCHESTRATOR_STATE_ACCOUNT`). A
  placeholder account, or a token for another one, is refused.
- Every release pin in the callers is a 40-character commit, all of them the same
  one: each `uses:` of a shared workflow, `orchestrator_ref`, an `ENGINE_REF`/`TOOLKIT_REF`
  env value and an `engine_ref` input. The scaffold's placeholder pin, a branch or a tag is refused.
- The shared package pin: a root `package.json` dependency on a folder of the engine
  repository must name a commit, the callers' commit, and `pnpm-lock.yaml` must have
  resolved that same commit (a moved pin without `pnpm install` fails the frozen install).
- The secrets: a name the environments file reads with `ctx.secret("…")` that the `secrets` block
  does not declare, a name read with `ctx.secret` that the block marks `required: false`, and a
  declared name nothing reads (no `ctx.secret` call, no workflow or script that fetches it) are
  warnings. An old `secrets.schema.json` beside a config that has the block is reported as ignored;
  one that does not parse is a skew. A name the file computes is not judged, because the check
  reads text.
- The engine range (below).
- The output dependencies on other repositories, listed (the line says so when
  there are none).

Where a value is computed in code (a name built from a stage), the check reads
the file's text and says only what the text says.

**A fleet** (`--fleet`, read-only): for each enabled entry it resolves the ref,
reads `orchestrator.config.ts` at that commit and reports the state account
per repository. An unreachable repository is a warning that names it, never a
silent skip; a disabled one is listed. Entries are the explicit `repos:` plus the
repositories `discover` rules join (a `plan-only` find is listed as not read; a rule
whose listing fails is a warning and removes nothing). Then:

- Two repositories of one organisation sharing an account is fine when they have
  the same `owner`, a warning when the owners differ, and a skew when the
  repositories belong to different organisations: one token opens every secret in
  an account, so each trust domain needs its own account.
- Two repositories declaring the same app name in one account would write the same
  state, which is a skew.
- Each entry's engine range is checked.

## The engine range

A repository states which engines it was written for:

```jsonc
// .devcontainer/devcontainer.json
"customizations": { "orchestrator": { "engine": ">=1.25.0 <2.0.0" } }
```

```ts
// orchestrator.config.ts
export default orchestrator.app({
  name: "shop",
  engine: ">=1.25.0 <2.0.0" /* … */,
});
```

A range is comparators joined by spaces, all of which must hold: `>=`, `>`, `<=`,
`<`, `=`. An engine outside the range refuses the file, naming the file, the
range and the engine's own version, before anything is read or applied. The
commands that read the dev-container file (`validate`, `plan`, `container …`)
and every `hq infra` command do this. Fix it by running the engine from a
release inside the range (the caller's pin), or by moving the range once the
repository has been moved. `doctor` reports both files' ranges, warns when they
differ or when one is missing.

## The state account is the boundary

The state bucket has one fixed name per account and one token opens all of it, so
repositories that must not read each other's secrets belong in different accounts.
Each repository says which account holds its state (`state.accountId`) and the
runner says which account its token belongs to; they must agree or every
`hq infra` command refuses. `doctor --fleet` is how a fleet owner sees which
repositories share an account.

## Move a fleet to a release: `hq fleet bump`

```sh
hq fleet bump --to vX.Y.Z --fleet .hq/factory.yml             # dry run (the default)
hq fleet bump --to vX.Y.Z --fleet .hq/factory.yml --repos acme/api,acme/web
hq fleet bump --to vX.Y.Z --fleet .hq/factory.yml --open-prs  # open the pull requests
```

It resolves the release tag to its commit, then for every entry of the fleet
reads the repository's workflows at its base branch and finds every pin:
each `uses: …/orchestrator-*.yml@<ref>` (and the shared actions), each
`orchestrator_ref:`, an `ENGINE_REF:` or `TOOLKIT_REF:` env value that is a commit,
and an `engine_ref:` input; in `orchestrator.config.ts`, the `engineRef` of `standard.values` (the
release a set renders its pipelines from); and in the root `package.json`, a dependency that names
a folder of the engine repository by commit (`"@scope/common":
"github:<owner>/<engine>#<sha>&path:packages/common"`, the shared package). Pins the
workflow computes are left alone. Every entry gets a line in the report:

| Row                              | Meaning                                                                                                                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `N file(s) on main`              | The files and lines that would change, with the old and the new commit                                                                                                          |
| `already on <tag>`               | Nothing to do                                                                                                                                                                   |
| `no caller workflow`             | The repository has no workflow that pins the engine                                                                                                                             |
| `not selected`                   | Left out by `--repos` (listed, not forgotten)                                                                                                                                   |
| `BLOCKED`                        | Its declared engine range excludes the release. Move the range on purpose, or pass `--widen-range` to raise an excluded upper bound for you                                     |
| `UNREACHABLE`                    | The repository could not be read, with the reason (a missing token, a deleted branch)                                                                                           |
| `[discovered]`                   | Beside a repository's name: a `discover` rule found it (an explicit entry for the same repository wins)                                                                         |
| `not joined`                     | A `plan-only` rule found it: listed, not bumped, until the rule says `join`                                                                                                     |
| `then: hq standard sync --write` | `standard.values.engineRef` moved: render the pipelines again with the new release and commit them with the pin (`standard check` flags a rendered file that is not the render) |
| `then: pnpm install`             | A dependency pin moved: the lockfile is not rewritten by the bump, so `pnpm install` must refresh it and be committed with the pins                                             |

The fleet is read the way `fleet status` reads it: the explicit `repos:` list plus the
repositories its `discover` rules join. A rule whose listing cannot be read gets its own
`discover … UNREACHABLE` line, removes nothing, and makes the command exit 1, because
repositories it would have listed were not bumped.

The dry run writes nothing anywhere. With `--open-prs` it opens one branch
(`orchestrator/bump-<tag>`) and one pull request per repository, a commit per file,
using your own token (`FACTORY_GITHUB_TOKEN`, or `GITHUB_TOKEN`) — never a
third-party bot. The token needs to write contents, workflows and pull requests in
each repository. A pull request already open from that branch is reported, not
duplicated. The command exits 1 when any repository was blocked, unreachable or
failed, so a script cannot mistake a partial bump for a complete one.

Review each pull request and let the repository's own checks run before merging:
the bump moves the pin, and the repository's own tests say whether it still works.

**One checkout, in place.** A repository whose rule is a direct push to its trunk (no
pull requests) bumps itself from its own checkout:

```sh
hq fleet bump --to vX.Y.Z --dir .            # dry run: the files and pins it would write
hq fleet bump --to vX.Y.Z --dir . --write    # rewrite them in place
hq fleet bump --to vX.Y.Z --dir . --write --sha <commit>   # offline: the release's commit given
```

It reads the same files from disk and writes nothing without `--write`. After a
write: `pnpm install` when the dependency pin moved (the lockfile records the commit
an install resolved), the repository's own checks, then push. `hq doctor --dir .`
confirms the pins agree afterwards.
