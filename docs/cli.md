---
title: The command line
description: Every hq command with its options and exit codes — starting a repository, checking it, running its environments, running hosts and pods, the board and a pod's repositories — and one status and doctor for all of it.
---

# The command line

`hq` is the one command, with a verb per job. This page lists every verb, what it reads, its
options and how it exits. The guides explain the ideas: [Modular repositories](modular-repos.md)
for `init`, `doctor` and `fleet bump`, [Environments](environments.md) for `infra`,
[The fleet file](fleet.md) and [Host specs](hosts.md) for hosts and pods, [Boards](board.md) for the board.

```sh
hq <verb> [arguments] [--option value] [--flag]
```

## Four commands to grow with

| You have             | The command                      | What it does                                                                  |
| -------------------- | -------------------------------- | ----------------------------------------------------------------------------- |
| One repository       | [`hq setup repo`](#setup-repo)   | Its dev-container file, its sandbox script and the hook that runs it          |
| Several repositories | [`hq setup fleet`](#setup-fleet) | The fleet file, the clones, the skills and one sandbox script for all of them |
| A need for a server  | [`hq setup host`](#setup-host)   | The host file, the missing credentials, the plan, and your approval of it     |
| A team               | [`hq team add`](#team)           | Lets a GitHub login hold a pod                                                |

`hq status` says which of the four you are on and the one next thing to do, and `hq help` prints these and the verbs of most days.
[From one repository to your team](growing.md) walks them.

The verbs follow the same rules, so what you learn from one holds for the next:

- A verb is a thing and an action, and an action has one word everywhere: `list`, `add`, `remove`, `up`, `down`, `sync`, `check`.
  `setup <thing>` does a whole step; `init <thing>` writes one file.
- `setup` and `team` change nothing until you say so. Bare, they show what they would do. `--write` writes files; `--approve` or `--yes` is
  for something outside the folder.
- Run again, a `setup` verb goes on from what is there, or changes nothing. It ends with one `next:` line.
- An option means the same in every verb. `--json` prints one object.

## The parts of `hq`

`hq` has two parts, and passes each verb to the one that owns it with the same arguments and exit code:

| Verbs                                                                                                                                                                                                                                                                                        | Part                                           | Where it runs        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | -------------------- |
| `fleet`, `host`, `gateway`, `tailnet`, `container`, `ci`, `validate`, `plan`, `resources`, `secrets`, `state`, `setup`, `team`, `bootstrap`, `infra`, `init`, `repo`, `standard`, `replicator`, `profiles`, `pod run`, `pod runs`, `pod sleep`, `pod wake`, `pod keep-awake`, `where`, `try` | the engine (`packages/orchestrator`)           | the HQ, a laptop, CI |
| `board`, `login`, `logout`, `whoami`, `token`, `hook`, `mcp`, `agent`, `pod <verb>`                                                                                                                                                                                                          | the board client (`packages/coordinator`)      | anywhere, pods too   |
| `ready`, `status`, `change`, `doctor`, `version`, `help`                                                                                                                                                                                                                                     | both ([Status and doctor](#status-and-doctor)) | anywhere             |

A pod carries no engine: there an engine verb says so and exits `2`. The two parts are also commands of
their own, `orchestrator` and `coordinator`, for one more release; after it, `hq` is the only one.

The docs write `hq`, the command the installer below leaves on your machine. Where it is not installed, `pnpm hq <verb>` from
the folder of your HQ is the same command; the pages an agent follows there write that. In a repository that holds an HQ and is not a copy of `hq`, run
`node <checkout>/packages/hq/bin/hq.mjs <verb>` from the repository. In a pod, `hq` is on the path. On any
other machine, install it:

```sh
curl -fsSL https://hqrepo.com/install.sh | sh
```

That is a whole release, engine included, under your home folder (the installer's last lines say where). It needs git and Node.js 22.18 or
newer. Run it again to move to the newest release; `HQ_VERSION=vX.Y.Z` picks one. `npx @clankerlabs/hq <verb>` is the small one: the
board client and no engine. Both hand over to the HQ's own copy inside an HQ you have trusted ([Boards](board.md#the-hq-command)).

`pnpm` prints two lines of its own before what a command prints. A program that reads `--json` leaves them out with
`pnpm --silent hq <verb> --json`, or runs `node packages/hq/bin/hq.mjs <verb> --json`.

Options are `--name value`, `--name=value` or a bare `--flag`, and they go after the verb. `hq help` (or
`--help`, or no verb at all) prints the four commands and the verbs of most days, `hq help --all` every verb by part; `hq <engine verb> --help` prints that verb's
options. A mistyped verb is told the nearest one.

## Exit codes

Every verb follows the same convention, so a workflow can tell a failure from a mistake:

| Code | Meaning                                                                                                               |
| ---- | --------------------------------------------------------------------------------------------------------------------- |
| `0`  | Done: the files are valid, the check passed, the change was made.                                                     |
| `1`  | The verb ran and said no: a validation error, a policy violation, skew between files, a missing secret, a failed run. |
| `2`  | The command was wrong: a missing or contradictory option, an unknown verb. Nothing was read or changed.               |

Two verbs add a meaning, and say so below: `infra drift` exits `2` for drift it found (a failure
to run is still `1`), and `doctor --strict` exits `1` for a warning. An unexpected error exits `1`
with one `error:` line on standard error.

Every verb parses its options strictly: an option the verb does not have, a flag given a value it does not take,
or a value flag with no value exits `2` with that verb's usage, so a misspelt `--dry-rum` never runs the verb.
`hq <verb> --help` and `hq help <verb>` print the usage and exit `0`; `hq help --all` lists every verb, and `hq version`
prints the engine's version. Options go after the verb.

## What the verbs read

| Variable                      | Used by                       | Meaning                                                                                                                                                        |
| ----------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REPLICATOR_STATE_TOKEN`      | `infra`, `host`, `secrets`    | The one credential that opens the state and the stored secrets. Read from the environment, never from an argument.                                             |
| `ORCHESTRATOR_STATE_ACCOUNT`  | `infra`, `doctor`             | The account the token belongs to. A config naming another account is refused.                                                                                  |
| `ORCHESTRATOR_WORKDIR`        | `infra`                       | Where a run keeps its working files. Default: the runner's temporary folder.                                                                                   |
| `ORCHESTRATOR_ENGINE_VERSION` | every verb that reads a range | Overrides the engine's own version, for a dry run against a repository's declared range.                                                                       |
| `FACTORY_ROOT`                | `--host <id>`, `init`         | Your HQ: its `.hq/` folder holds `hosts/<id>.yml` and `factory.yml`. Default: the `.hq/` found from the folder you run in, up to the top of the git work tree. |
| `FACTORY_GITHUB_TOKEN`        | `fleet bump`, fleet reads     | A token of yours for private repositories (`GITHUB_TOKEN` is the fallback).                                                                                    |

A host given as `--host` is a host id (`.hq/hosts/<id>.yml`), a path to a `.yml` file, or a
`host.ref` (a repository reference).

## Starting and checking a repository

### `setup repo`

```sh
hq setup repo [<folder>] [--name <name>] [--port <label>=<number>[:public][:<health path>] …]
              [--script short|whole] [--no-check] [--pull-request] [--write] [--json]
hq setup repo [<folder>] --remove [--pull-request] [--write] [--json]
hq setup repo [<folder>] --print [--name <name>]
```

One repository, with no HQ and no server: writes one script that sets up its cloud agent sessions ([where it runs by itself](growing.md#1-one-repository)). It reads the lockfile, the dependencies
and a compose file, and plans the files listed in [From one repository to your team](growing.md#1-one-repository). A dev-container file
that is there is used and never changed. A Feature in it that the engine does not ship is named and left out of the script.

Bare, it prints the plan and writes nothing. `--write` writes the files.

| Option           | Meaning                                                                                                                                                                                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--script short` | The script names one release of HQ by its commit and gets it when it runs. The default, except where the whole script is there already. Needs Node.js 22.18 or newer in the sandbox, and an `hq` that is a release.                                                   |
| `--script whole` | The script holds every step itself and fetches nothing of HQ. It is long, and an edit of the dev-container file needs `--write` again.                                                                                                                                |
| `--no-check`     | Leaves the GitHub check out.                                                                                                                                                                                                                                          |
| `--pull-request` | With `--write`, puts the change in one pull request of the repository's own `origin`, from a branch `hq-setup` (or `hq-remove`) off its default branch, with your git and `gh` sign-in. Without `gh` it pushes the branch and prints the page that opens the request. |
| `--remove`       | Takes out what `setup repo` wrote. A dev-container file you edited, your own hooks and your own ignore lines stay.                                                                                                                                                    |
| `--print`        | The whole script on standard output: what the short one runs.                                                                                                                                                                                                         |

Exit `1` when the folder is not the top of a git
repository or its dev-container file is refused.

### `init`

```sh
hq init [--dir <repo>] [--name <app>] [--zone <dns zone>]
                [--profile static-site|worker|site-and-worker|repo]
                [--account <id>] [--ref <sha>] [--release <tag>]
```

Writes the files a repository owns and prints what to do next. It never overwrites: if any file it
would write exists, it writes nothing, lists them and exits 1.

| Option             | Meaning                                                                                                                                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dir <repo>`     | The repository's root. Default: the current folder.                                                                                                                                                                                             |
| `--name <app>`     | The app's name; the state is kept under it. Default: the folder's name, made lowercase and dashed.                                                                                                                                              |
| `--zone <zone>`    | The DNS zone the stages' names live in. Default: a placeholder `doctor` refuses.                                                                                                                                                                |
| `--profile <name>` | What kind of repository: `static-site` (a site and its publishing contract), `worker` (an edge Worker) `site-and-worker` (both) or a standard's name such as `repo` (the repository standard's layout, below). Without it, the bare config.     |
| `--static`         | The same as `--profile static-site`. Refused beside a different profile.                                                                                                                                                                        |
| `--account <id>`   | The account that holds the state, 32 hex characters. Default: the one account the shell's `CLOUDFLARE_API_TOKEN` sees, else a placeholder `doctor` refuses.                                                                                     |
| `--ref <sha>`      | The engine commit a standard's pipelines pin (`standard.values.engineRef`), 40 hex characters. Default: the release the engine checkout runs (its newest release tag under `HEAD`, and that tag's commit), else a placeholder `doctor` refuses. |
| `--release <tag>`  | The release's name, written as a comment beside each pin.                                                                                                                                                                                       |

Every profile writes the dev-container file and `orchestrator.config.ts` (with its `secrets` block), and no
workflow: a repository gets its pipelines by declaring a standard, and `--profile repo` writes them rendered with
the rest ([The standard](standard.md#start-with-it)). `static-site` adds a `static` block to the config, `worker` adds
`worker/index.mjs`, and `site-and-worker` adds both. Exit `0` written, `1` refused or invalid.

### `doctor`

```sh
hq doctor [--dir <repo>] [--fleet <fleet file>] [--strict] [--json]
hq doctor [<fleet file>] [--host <id>] [--strict] [--json]
```

This is the engine's part of `hq doctor`; the board client's part follows it ([Status and doctor](#status-and-doctor)),
and with `--json` the engine's report is the `engine` field of one object. The first form checks that a
repository's files agree with each other, with the engine and with the
state account; `--fleet` does the same for every repository of a fleet and reports which share an
account. The second form is the skew report for a checkout: the engine's pins, the caller's pins,
the base image, the gateway tag and the host. For a fleet with a pod it also reads this device's own `tailscale` client and says whether the connection to
the pod's device uses the hybrid post-quantum key exchange, and which client to update when it does not; a machine
without the client adds no line.
Both are read-only.

With `--host <id>` the second form adds the host's **readiness**: the checks of its profile
([`profiles`](#profiles)), one line each, read even before there is a fleet file:

| Check       | Profiles                | What it does                                                                                                                                                                                                       |
| ----------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `docker`    | `docker`, `kind`        | `docker info` and `docker compose version` on this machine (through `sudo -n` for `runAs: root`); for `kind`, `docker info` and its cgroup version (the node's kubelet needs v2), once pods on a cluster are built |
| `kube`      | `kind`, `kubernetes`    | `kind`: the cluster's node container runs the pinned node image (a skip until `host up` makes it), once pods on a cluster are built; until then every check of a cluster host is a skip                            |
| `arch`      | `docker`, `kind`        | this machine's processor is one the images are built for (amd64 or arm64); another is a warning                                                                                                                    |
| `ssh`       | `ssh`, `hetzner`, `aws` | the `ssh` client is here; for a server you run with no tailnet, one TCP connect to its port 22                                                                                                                     |
| `tailscale` | all                     | this machine's tailnet client is installed and connected; required when the host is reached over its tailnet                                                                                                       |
| `secrets`   | all                     | the names the host reads, checked against the store when its values are in the environment (`factory-secrets`)                                                                                                     |
| `provider`  | `hetzner`, `aws`        | one read the vendor does not bill: for `hetzner` its list of locations, for `aws` `GetCallerIdentity`                                                                                                              |

Each line is `ok`, `missing` (a program or a credential is not there), `failed` (it is there and the probe
failed), `warning` or `skip` (not checked, and why). A host whose runtime this release does not build (a cluster,
`kind` or `kubernetes`) is probed for nothing: each of its checks is a `skip` that says so. A probe has 10 seconds. The doctor never makes a billed
call and never opens a store: a bucket read is a metered request, so a check that needs a stored value it does not
hold is a `skip` that names `setup plan`, which opens it. A required line that is `missing` or `failed` makes the
host not ready, and the doctor exits `1` naming it (`doctor: host local is not ready: docker missing`). With
`--json` the section is the report's `readiness` field: `{ host, profiles, lines: [{ check, status, required,
message }], ok }`.

Each finding is `ok`, `warn` or `SKEW`. In the repository form the secrets are checked too: a name
the environments read that the config's `secrets` block does not declare, a name read with
`ctx.secret` that the block marks `required: false`, and a declared name nothing reads are warnings.

| Option           | Meaning                                                                                |
| ---------------- | -------------------------------------------------------------------------------------- |
| `--dir <repo>`   | Check one repository, offline.                                                         |
| `--fleet <file>` | Check a fleet file and each enabled repository at its pinned ref.                      |
| `--host <id>`    | The host to check against (the skew form), and whose readiness to check.               |
| `--strict`       | Count warnings as failures.                                                            |
| `--json`         | Print the findings as JSON (`findings`, `ok`, and under `--strict` the warning count). |

Exit `0` when there is no skew, the host is ready (and, under `--strict`, there is no warning), `1`
otherwise, `2` for a missing path.

### `ci audit`

```sh
hq ci audit [--workflow <file>[,<file>…]] [--runs <n>] [--repo <owner/name>] [--branch <name>] [--event <name>] [--fixture <file>] [--json]
```

Where a repository's CI time goes. It reads the completed runs of the named workflow files (default:
all of them, the last 150) with `GITHUB_TOKEN` (`actions: read`, never a new secret) and splits every
job into **waiting** (queued for a runner), **setup** (set up, checkout, setup-\*, cache, install,
containers) and **running** (the checks), at p50 and p95, then lists the slowest steps. The biggest
bucket is the one to fix first ([CI speed](ci-speed.md)). It prints a markdown table, or the numbers
with `--json`, and changes nothing. `--repo` defaults to `GITHUB_REPOSITORY`; `--fixture` reads a
saved run list instead of the API. One copy lives in the engine, so every repository runs the same
audit from its pinned engine checkout.

### `standard check`

```sh
hq standard check [--dir <repo>] [--profile <name>] [--standards <dir>] [--strict] [--json]
```

Checks that a repository's tree follows its standard: deployable programs under `apps/`, shared
libraries under `packages/`, the root files, and what each unit holds. It reads the folder and
the repository's `orchestrator.config.ts` (the `standard` declaration), and changes nothing. Each
finding names the rule, the path and what to do; a path the declaration exempts is listed with
its reason. [The repository standard](standard.md) explains the rules and the declaration.

| Option              | Meaning                                                                                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dir <repo>`      | The repository's root. Default: the current folder.                                                                                                                   |
| `--profile <name>`  | The standard to check against. Default: the one the config declares. Wins over the declaration.                                                                       |
| `--standards <dir>` | A folder of standards looked in first (also `ORCHESTRATOR_STANDARDS_DIR`), before the config's `standard.source`, the sets `replica.json` names and the engine's own. |
| `--strict`          | Count warnings as failures.                                                                                                                                           |
| `--json`            | Print the report as JSON (`standard`, `findings`, `exempted`, `ok`).                                                                                                  |

Exit `0` when nothing is to be fixed (and, under `--strict`, nothing is warned), `1` otherwise,
`2` for a missing folder, an unknown standard or no standard to check against.

### `standard sync`

```sh
hq standard sync [--dir <repo>] [--profile <name>] [--standards <dir>] [--name <name>] [--ref <sha>] [--release <tag>] [--write] [--json]
```

Creates the files a standard starts a repository with: the workspace `package.json`,
`tsconfig.base.json`, `.gitignore`, `README.md`, `CLAUDE.md` and the CI caller
`.github/workflows/ci.yml`. It is a dry run until `--write`, creates only what is missing, and never
overwrites a file. `--ref` is the 40-character release commit the caller pins (without it, the
release the engine checkout runs, else a placeholder that `hq doctor` refuses). Exit `0`, or `2` for a bad option.

### `standard new`

```sh
hq standard new <app|package> <name> [--dir <repo>] [--profile <name>] [--standards <dir>] [--ref <sha>] [--release <tag>]
```

Writes a unit that already follows the contract: `apps/<name>` or `packages/<name>` with a
`package.json`, a `tsconfig.json` extending the root base, and `src/index.ts`. It refuses a name
that is taken or not lowercase words joined by dashes. A set's unit template may pin a dependency
on the engine repository: `--ref` is the 40-character release commit it pins (without it, the
release the engine checkout runs, else a placeholder that `hq doctor` refuses).

### `standard adopt`

```sh
hq standard adopt [--dir <repo>] [--profile <name>] [--standards <dir>] [--json]
```

Prints the plan for bringing an existing tree to its standard and changes nothing: the files
`standard sync --write` would add, each folder to move with the `git mv` line for every place it
could go and how many other files mention it, and the edits a person makes. A folder that cannot
move yet is kept with an exemption and a reason.

### `replicator`

```sh
hq replicator export --rev <tag|commit> --tag <tag> --owner <login> [--owner-name <name>] --api-origin <https origin> [--value <key>=<literal>]... [--manifest <file>] --out <dir>
hq replicator check <dir> [--source <repo>] [--target-owner <login>] [--allow-value <literal>]... [--manifest <file>] [--run [--keep-going] [--checked-tree <id>]] [--write-tree <file>] [--all] [--json <file>]
hq replicator notes --tag <tag> [--rev <commit>] [--owner <login>] [--allow-value <literal>]... [--manifest <file>] --out <file>
hq replicator publish --dir <export> --tag <tag> --remote <url> [--mode push|branch] [--notes <file>] [--owner <login>] [--allow-value <literal>]... [--manifest <file>] [--dry-run]
```

Turns one release of a repository into a copy for another owner, checks it and publishes it. A
repository declares the targets (its replicas) in `orchestrator.config.ts`, and the rendered
`replicas.yml` runs the four verbs for each one on a release ([Replicas](replicas.md)). The
mechanism is plain Node with no dependency (`packages/orchestrator/replicator`), so every copy
carries it, and each verb passes its arguments to the file of the same name with the same streams
and exit code.

- `export` builds the copy's tree from the revision with `git`, never from the working tree, so the
  same revision and owner give the same bytes (it prints the tree's hash). `--rev` is the tag or
  commit to export, `--tag` the release it is named as, `--owner` the login the copy is for,
  `--owner-name` the display name its README title carries (default: the login) and `--api-origin`
  the https address of the gateway the copy's app is stamped with. The repository's export
  manifest classifies every tracked file, and an unclassified or stale entry stops the run.
  `--manifest <file>` names the manifest of the replica the copy is for (a `.json` path inside the
  repository; without it, the repository's own manifest), and `check`, `notes` and `publish` take it
  too. `--value <key>=<literal>` (repeatable) declares one deployment value of the target, from the
  closed list `siteDomain`, `pagesProject`, `appDomain`, `appPagesProject` and `stateAccountId`
  ([Declaring replicas](environments.md#declaring-replicas)).
- `check` is the gate a copy passes before anything is published: it refuses a name of the source
  (its organisation, repositories, domains, hosts, stores, accounts and logins, derived from the
  source's own files), the shape of a credential, a pointer to a path the copy lacks, and a file of
  the source's own deployment. `--target-owner` lifts the source's organisation name when the copy is
  published under it. `--allow-value <literal>` (repeatable) lifts one deployment value that the
  target declares, such as its site domain: exactly that literal, in any case and not as part of a
  longer word, for this copy only. The same text in a copy checked without it, or with another
  target's values, is a finding. `--run` then installs the copy and runs the checks it carries;
  `--keep-going` runs every step and lists each one that fails, where the default stops at the first.
  `--write-tree <file>` writes the id of the copy's git tree (every path, mode and byte) once everything asked
  for has passed, and `--run --checked-tree <id>` leaves the copy's own checks out when the copy is that very
  tree. The gate itself always runs.
  Warnings are summarised by rule, `--all` lists each with its line, and `--json <file>` writes every
  finding as `{ id, severity, path, line }`, never the text matched.
- `notes` writes the release notes of a tag: the conventional commit subjects since the previous
  release, each checked once more, a subject that names a source identity dropped. Run it in a
  clone that holds the tags; `--rev` defaults to the tag, and `--out <file>` is the file `publish`
  reads with `--notes`.
- `publish` puts one commit (and the tag) on the target's `main`, or on `upgrade/<tag>` with
  `--mode branch`; a tag the target already holds is left alone. `--dry-run` makes the commit in a
  scratch clone, prints it and pushes nothing. The token is `CN_PUBLISH_TOKEN`, read by a git
  credential helper and never an argument.

Exit `0`, `1` when the gate refuses the copy or a step fails, `2` for an unknown verb.

### `init --profile <standard>`

`hq init --profile repo` writes what `init` writes plus the files of `standard sync`,
and a `orchestrator.config.ts` that declares the standard. The result passes `standard check
--strict` untouched. It refuses to run, writing nothing, when any of those files already exists.
Any standard the engine knows works the same way: one of the sets `replica.json` names, or one in a
folder given as `--standards <dir>` ([A set of your own](standard.md#a-set-of-your-own)).

### `fleet bump`

```sh
hq fleet bump --to <release> [--fleet <file>] [--repos <owner/name,…>]
                      [--open-prs] [--widen-range] [--json]
```

Moves every repository's engine pins (its rendered pipelines' `engineRef` and the callers of the host and pod workflows) to a release's commit. A dry run listing every file and
pin unless `--open-prs`, which opens one branch and one pull request per repository with your own
token (`FACTORY_GITHUB_TOKEN` or `GITHUB_TOKEN`). `--widen-range` raises an excluded upper bound of
a repository's engine range. Exit `0` when every repository was handled, `1` when one was blocked,
unreachable or failed, `2` for a missing `--to`, a missing token under `--open-prs`, or `--dry-run`
beside `--open-prs`.

## The HQ and its siblings

Your own copy of the `hq` repository is the **HQ**. By default the repositories its fleet file (in its `.hq/` folder) lists are directories
next to it, each under its name: `../<name>` from its root
([The fleet file](fleet.md#the-hq-working-across-the-repositories)). These verbs read the
fleet file and those directories and nothing else: no host, no network, no credential. Run them
from any folder of your HQ; `--fleet <file>` names a fleet file elsewhere.

With no fleet file they print one line that says how to make one and exit `2`.

### `fleet list`

```sh
hq fleet list [--fleet <file>] [--workspace-root <dir>] [--json]
```

One row per entry of the fleet file: its name, kind (`container`, `workspace`, or `disabled`), ref,
the path of its checkout, relative to `.hq/` (`..` for the entry that is the HQ's own repository; `../../<name>` for every other unless the
[layout](fleet.md#where-the-checkouts-are-workspace) says another place),
whether it is checked out, which of `AGENTS.md` and `CLAUDE.md` it carries, and the worker `fleet run`
would start there. Repositories a `discover` rule would list are not shown (listing them needs the
network); `fleet status` shows them.

`--json` is a versioned contract, `"version": 1`, described by
[`schemas/factory-fleet-list.v1.json`](../schemas/factory-fleet-list.v1.json). A field is added inside a version, never
renamed or retyped. It is what an editor, a workspace template, a repository's script or an
agent harness reads instead of guessing where the checkouts are:

```json
{
  "version": 1,
  "hq": {
    "repository": "acme/hq",
    "entry": "acme/hq",
    "root": "/abs/path/to/hq"
  },
  "layout": {
    "root": "/abs/path",
    "rootValue": "../..",
    "source": "default",
    "readable": ["../../"]
  },
  "agents": null,
  "repos": [
    {
      "name": "api",
      "slug": "acme/api",
      "url": "https://github.com/acme/api",
      "ref": "main",
      "kind": "container",
      "path": "../../api",
      "dir": "/abs/path/api",
      "hq": false,
      "present": true,
      "rules": ["AGENTS.md"],
      "agent": null,
      "env": { "file": ".env.local", "secrets": ["API_TOKEN"] }
    }
  ],
  "discover": 0
}
```

`dir` is the checkout as an absolute path, `layout.source`
says which place decided the root, and `layout.readable` lists the folders an agent started in the HQ
may read besides it (relative to the HQ, with a trailing slash).

### `fleet workspace`

```sh
hq fleet workspace --write <file>.code-workspace [--force] [--fleet <file>] [--workspace-root <dir>]
```

Writes a multi-root editor workspace file: the HQ and every checked-out repository as a folder, with
paths relative to the file. Several editors and agent environments import this open format. It is
written only when asked, never by `standard sync`, and an existing file is kept (exit 1) unless
`--force`. Exit `2` without `--write`.

### `fleet clone`

```sh
hq fleet clone [--fleet <file>] [--repos <name,…>] [--pull] [--json]
```

Clones every repository that is not checked out where the layout puts it (next to the HQ by default), with your own `git`
and whatever access it has, then checks out the entry's branch. An entry pinned to a commit is left
on the repository's default branch. A directory that exists is never touched: a checkout is left as
it is, and a folder that is not a checkout is reported and left. `--pull` runs `git pull --ff-only`
in the checkouts that are there; one that cannot fast-forward is reported and stays where it was.
Exit `0` when everything is checked out (it says so when there was nothing to do), `1` when a clone
or a pull failed or a folder was in the way.

### `fleet exec`

```sh
hq fleet exec [--fleet <file>] [--workspace-root <dir>] [--repos <name,…>] [--max <n>]
                      [--include-hq] [--allow-absent] [--json]
                      -- <command> [args…]
```

Runs one command in every checked-out repository of the fleet, in that repository's directory.
The command is the words after `--`, run as an argument list: no shell reads it, so a quote or a
`$` in an argument is text. At most `--max` run at once (default `4`). The HQ is left
out unless `--include-hq`. Each command also gets `ORCHESTRATOR_HQ`, the HQ's
directory. It prints each repository's output, then one result per repository. Exit `0` when every
command succeeded, `1` when one failed or a repository is not checked out (it names it;
`fleet clone` fetches it), `2` for a missing command. `--allow-absent` names a repository that is
not there and skips it without failing: a task folder that holds only some of the repositories.

### `fleet run`

```sh
hq fleet run --task <file> [--skill <name>] [--fleet <file>] [--workspace-root <dir>]
                     [--repos <name,…>] [--agent <worker>] [--max <n>] [--include-hq]
                     [--allow-absent] [--dry-run] [--json]
```

Starts one worker per repository, in that repository's checkout, all with the same prompt: the
worker rules file of the HQ (the fleet file's `agents.rules`), then with `--skill` the
text of `.agents/skills/<name>/SKILL.md`, then the task file. The worker is a command the fleet
file's [`agents`](fleet.md#agents-which-command-a-worker-is) block names: `--agent` for every
repository, else the entry's own `agent`, else `agents.default`. Nothing is sent on the worker's
standard input, and it gets `ORCHESTRATOR_HQ` like `fleet exec`.

| Option           | Meaning                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `--task <file>`  | The task: a text file. Required.                                                                                                  |
| `--skill <name>` | A skill of the HQ to put before the task. An unknown name is an error that lists the skills there.                                |
| `--repos <a,b>`  | Only these repositories (by name or `owner/name`). Default: every enabled entry except the HQ's own.                              |
| `--agent <name>` | One worker for every repository, over the fleet file's choice.                                                                    |
| `--max <n>`      | How many run at once. Default `4`.                                                                                                |
| `--include-hq`   | Also run in the HQ.                                                                                                               |
| `--allow-absent` | A repository that is not checked out is named and skipped, and is not a failure.                                                  |
| `--dry-run`      | Write nothing and start nothing: print each repository's directory, exact command and the prompt's parts. Same input, same bytes. |

Each repository's prompt and the worker's output are kept in the HQ under
`.orchestrator/agents/<run>/` (`<name>.prompt.md`, `<name>.log`), and the result table says where.
Exit `0` when every worker succeeded; `1` when one failed, a repository is not checked
out (unless `--allow-absent`), or the rules file, the skill or the task file is missing; `2` for a missing `--task`, an
unknown `--agent`, or a fleet file with no `agents:` block (one line says what to add).

### `repo new`

```sh
hq repo new <name> [--profile static-site|worker|site-and-worker] [--fleet <file>]
                    [--owner <login>] [--ref <sha>] [--release <tag>]
                    [--standard <id>] [--standards <dir>] [--write] [--json]
```

Starts a repository that has every feature from its first commit, as the folder `../<name>` next to
the repository that holds the HQ, and lists it in the fleet file. It composes the verbs that exist: the
standard's layout and files, the dev-container file, the environments config (`--profile` picks a
static site, a Worker or both, as in [`init`](modular-repos.md#start-a-repository-hq-init);
without it the bare stages), and the CI and environments callers pinned to `--ref` (without it
the release the engine checkout runs, else the placeholder `doctor` refuses). It adds the repository's own `AGENTS.md`, which points back at
the HQ by a relative path and carries the standard's rules, and a `CLAUDE.md` that
imports it. The standard is `repo` unless `--standard` names another one of the search.

The fleet file gains one entry after the last one: `url` (`https://github.com/<owner>/<name>`,
the owner from `--owner`, else the owner of the HQ's `origin` remote), `ref: main`,
the `access` block copied from the HQ's own entry (the first entry when the HQ is not listed),
and no `allow`, so it grants nothing until the host owner says what its dev-container file may ask
for. The file is edited as a document: every comment and every other byte stays, and the result is
read back through the fleet schema before it is written.

It is a dry run: it prints every file it would write and the change to the fleet file, and writes
nothing. `--write` writes the folder (an empty folder is used, one with files is refused; no file is
overwritten) and the entry. A name the fleet already has is refused, whoever owns it. The same command
again, with the repository as it was written, changes nothing and says so. `--json` prints
`{ ok, status, name, dir, url, files, fleet, next, errors }`, `status` one of `dry-run`, `written`,
`unchanged`, `refused`.

It runs no `git`, creates nothing on the code host and makes no network call. What is left is
printed as commands to run from the repository that holds the HQ: install in the new folder (its lockfile is the
one file the standard's check still wants), the first commit, the repository on the code host,
`hq standard check --strict --dir ../<name>` and `hq validate --siblings`
(which reads only a folder that is a checkout, so after the first commit). Exit `0` for a dry run,
a write or nothing to do; `1` for a refusal (a name or a folder taken, a fleet file the schema
refuses); `2` for a command that is wrong (no name, an unknown profile, no `origin` remote and no
`--owner`, no fleet file).

### `validate --siblings`

```sh
hq validate [<fleet file>] --siblings [--host <ref>] [--json]
```

The fleet check of `validate`, with each repository's dev-container file read from its checkout next
to the fleet file instead of from its ref: what is on disk, committed or not. A repository that is
not checked out is an error that names where it was expected. It does not go with `--offline`
(exit `2`).

### `validate --against`

```sh
hq validate [<fleet file>] --against <other fleet file> [--against <another>] [--json]
```

The check for two or more teams on one cloud account, one tailnet or one DNS zone. A team is a
fleet: each fleet file is right alone, and what two of them cannot share only shows when both are
read together. `--against` repeats, and every pair of the files is compared (the first file counts
as one of them). It reads each fleet file and the host spec or specs it names, plus, for a fleet
without a `pod:` block, the name templates in each entry's dev-container file from its checkout next
to the fleet file. It fetches no repository from GitHub and changes nothing.

It refuses what two fleets cannot share, and every line names both files and the field each one
writes it in:

| Clash                    | Fields compared                                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Pod project name         | `pod.hostnames.default` (its first label), where the two hosts keep their state in one place                    |
| Tailnet device name      | `pod.tailscale.hostname`                                                                                        |
| Public names in one zone | `pod.hostnames.default` and `pod.hostnames.port`, an entry's `hostnames`, `gateway.host`                        |
| Gateway origin           | `gateway.host`, and the app origin `https://app.<first zone>` of `dns.zones[0]`                                 |
| State stack              | `state.orchestrator.app` with the host `id`                                                                     |
| Host name                | `id` (names the tailnet device and the DNS ownership tag)                                                       |
| Cloud resource names     | `namePrefix`, for one machine provider                                                                          |
| Gateway cluster          | `gateway.cluster.bucket` (the same bucket and prefix, or one prefix inside the other) and the stored key's name |

The host spec names no tailnet, so the check takes the fleets to share one. It takes them to share
a cloud account unless the spec says otherwise: a state kept in another cloud account, another
AWS region or another `state.orchestrator.app` is not a shared state, and names under different zones
are different names. A host with `gateway.remote: true` runs no gateway and claims no gateway name.

Exit `0` when the fleets share nothing, `1` when any pair clashes or a file cannot be read, `2` for
a wrong command (no file after `--against`, one file named twice, or `--siblings`, `--offline` or
`--host` given with it). `--json` prints `{ ok, files, collisions, notes }`; each collision carries
its `kind`, both sides (`file`, `field`, `value`), what goes wrong and what to change. A `note` says
what could not be compared, for example an entry whose repository is not checked out.

Two teams that each keep the default `dev-{user}` pod name:

```sh
$ hq validate acme/.hq/factory.yml --against beta/.hq/factory.yml
error: pod project name: acme/.hq/factory.yml (pod.hostnames.default: `dev-{user}.{zone}`) and beta/.hq/factory.yml (pod.hostnames.default: `dev-{user}.{zone}`): both name a person's pod `dev-{user}` ... Put each team's own literal in the template, for example `dev-{user}-acme.{zone}`.
error: tailnet device name: acme/.hq/factory.yml (pod.tailscale.hostname: `dev-{user}`) and beta/.hq/factory.yml (pod.tailscale.hostname: `dev-{user}`): ...
$ echo $?
1
```

With `dev-{user}-acme` in the first fleet's templates and `dev-{user}-beta` in the second's, the same
command prints `no collisions between 2 fleet files` and exits `0`. The guide is
[Two teams on one account](fleet.md#two-teams-on-one-account).

## Running a repository's environments

Every `infra` verb needs `--config <orchestrator.config.ts> --stage <stage>` and the state
token. The stage is a name the config lists, or a preview's name such as `pr-12`.

| Verb                                    | What it does                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra stage`                           | Prints what the stage name is (a listed stage or a preview, protected or not) as JSON. Reads the config only; no credential.                                                                                                                                                                                                                                         |
| `infra diff`                            | Prints every step a deploy would take, any policy violation and a plan digest. Never applies.                                                                                                                                                                                                                                                                        |
| `infra deploy`                          | Applies the diff, only if it passes the policy; with `--approve <digest>`, only the plan that has that digest. Publishes the stage's plain outputs for other apps.                                                                                                                                                                                                   |
| `infra remove`                          | Deletes everything the stage created, its data included, and fails if anything is left. Without `--confirm "remove <stage>"` it lists what it would delete and changes nothing (a preview needs no confirmation).                                                                                                                                                    |
| `infra unlock`                          | Clears the stage's state lock, which a killed run leaves behind and every later command then fails on. Needs `--yes`, or `--confirm "unlock <stage>"`.                                                                                                                                                                                                               |
| `infra drift`                           | Refreshes the stage's state from the cloud and compares it with the program. Never applies.                                                                                                                                                                                                                                                                          |
| `infra secrets set <NAME>`              | Stores one secret of the stage; the value is read from standard input. A record of when and by what it was stored is kept beside it, never the value.                                                                                                                                                                                                                |
| `infra secrets get <NAME> --out <file>` | Writes one stored value to a file (mode 0600, masked in logs, never printed).                                                                                                                                                                                                                                                                                        |
| `infra secrets check`                   | Lists the required secrets the stage lacks, by name only.                                                                                                                                                                                                                                                                                                            |
| `infra secrets ensure`                  | Stores what the `secrets` block declares: given in a values file, else generated.                                                                                                                                                                                                                                                                                    |
| `infra token-check`                     | Asks whether the state token is the declared account's and no wider; exit `1` when it is refused. Never prints the token.                                                                                                                                                                                                                                            |
| `infra worker inspect`                  | Reads what the account holds for the repository's Workers today, with no change: each script's Durable Object migration tag, compatibility date, classes and routes (`--only a,b` keeps some; `--account`, `--account-secret` and `--token-secret` name the account and the stored token). Names and tags only; exit `1` when a `--only` name is not in the account. |
| `infra previews`                        | Lists the app's preview stages in the state bucket against their `ttl`; `--expired` lists only the expired ones, and `--remove --yes` removes them the way `infra remove` does.                                                                                                                                                                                      |
| `infra static-contract`                 | Writes the static-site toolkit's contract built from the config's `static` block (`--out <file>`, else standard output); exit `3` when the config publishes no static site.                                                                                                                                                                                          |

`infra diff` and `infra deploy` first check the declared secrets (when the config has a `secrets` block): if any
required secret is missing, they stop before planning, name every missing secret at once and print
the exact `hq infra secrets set NAME …` line for each.

| Option                    | Verbs                       | Meaning                                                                                                                               |
| ------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--config <file>`         | all                         | The environments file.                                                                                                                |
| `--stage <stage>`         | all                         | The stage to act on.                                                                                                                  |
| `--allow-destroy <a,b,…>` | diff, deploy, drift         | Names of the resources this run may delete or replace.                                                                                |
| `--policy <fleet file>`   | diff, deploy, remove, drift | Adds the host owner's `policy:` rules (regions, labels, protected kinds, stage count).                                                |
| `--import <name=id,…>`    | diff, deploy, drift         | Adopts live resources the program declares instead of creating them.                                                                  |
| `--approve <digest>`      | deploy                      | Applies only the plan whose digest `infra diff` printed (`plan digest: …`); if the plan changed since, applies nothing and exits `1`. |
| `--env-out <file>`        | deploy                      | Writes the reserved `__env` output to a private file; `--env-format shell` (default) or `docker` picks the line format.               |
| `--outputs-out <file>`    | deploy                      | Writes the stage's plain outputs as JSON.                                                                                             |
| `--summary-out <file.md>` | drift                       | Writes a short Markdown table for the job summary.                                                                                    |
| `--yes`                   | unlock, previews            | Confirms the verb: no run is using the stage (unlock), or the expired previews may be removed (previews `--remove`).                  |
| `--confirm <text>`        | remove, unlock              | The typed confirmation, exactly `remove <stage>` or `unlock <stage>`; for unlock, the alternative to `--yes`.                         |
| `--with-secrets`          | remove                      | Deletes the stage's own stored secrets too; the values shared by every stage stay.                                                    |
| `--if-absent`             | secrets set                 | Leaves a stored value alone.                                                                                                          |
| `--all-stages`            | secrets set, ensure         | Stores (or looks at) the app-wide value every stage reads until it stores its own.                                                    |
| `--values-file <file>`    | secrets ensure              | `NAME=value` lines. The file must be readable by its owner only (mode 0600); anything else is refused before a byte is read.          |
| `--json`                  | secrets check               | Prints `ok`, `present`, `missing` and `optionalMissing` as JSON — names only.                                                         |

A command that fails on the stage's state lock ends with its state: `HELD` (a run may still be using
the stage; wait, or clear it if none is active) or `STALE` (the lock is older than the 90 minutes a run
may take, so the run that took it is gone), and the exact `hq infra unlock --config … --stage …
--yes` line that clears it.

Exit codes: `0` done; `1` a policy violation, a missing required secret, a refused values file or
a failed run; `2` wrong arguments (for `infra unlock`, no confirmation). `infra drift` exits `0` when the stage matches its program, `2`
when it found drift and `1` when the run itself failed, so a scheduled job can tell a finding from a
failure.

## Starting a host

Four verbs take a new host from nothing to a spec the engine accepts, with its secrets stored
and its sign-in created, and two more write the files that name the repositories it runs. None of
them creates or changes a server; `host up` does that.

### `try`

```sh
hq try [<owner>/<name>] [--port <n>] [--setup "<command>"] [--run "<command>" --serves <n>] [--verbose]
hq try shell [<name>] [-- <command>]
hq try down --yes [--verbose]
```

A first container on this machine: Linux with the container engine (`docker`) and its compose plugin, no server, no account and no
HQ. It writes a host file (what `init host --profile docker` writes) and a dev-container file for one public
repository (`octocat/Hello-World` unless you name one) in a folder of its own, `$XDG_DATA_HOME/hq/try`
(without that variable, under the `share` folder of `~/.local`), and runs `host images`, `host up` and `container provision` on them. The first run builds the
developer image, 10 to 15 minutes and some 15 GB of disk; later ones reuse it. The container answers under
`localhost`, on this machine only.

With no more flags the container serves the repository's files. `--run` starts the repository's own app instead: it has
to listen on the port `--serves` names, on `0.0.0.0`, and answer `/` with HTTP 200. `--setup` runs once before it, for
example `npm ci`. `--port` is the local port the names answer on, when 80 is taken. Another repository name adds a
second container beside the first. What each step prints is shown when it fails, or always with `--verbose`; run
the same command again to go on from a failure.

`try shell` opens a shell in the container (`container shell`). `try down --yes` removes the containers **with
their files**, so push what you want to keep, then stops the host; the image stays. The same steps by hand, in an HQ of yours, are in the
[quickstart](quickstart.md#on-this-machine).

### `init host`

```sh
hq init host --profile docker|kind [--id <id>] [--port <loopback port>] [--gateway] [--dir <repo>]
hq init host --profile ssh|hetzner|aws --id <id> --zone <dns zone> [--gateway] [--image-namespace <registry/namespace> --image-signer <owner/name@branch>]
                     [--private-images] [--dir <repo>]
hq init host --profile kubernetes --id <id> --context <kubeconfig context> --zone <dns zone> [--allow-exec-plugins]
                     [--load-balancer] [--tls-secret <name>] [--cert-issuer <name>] [--state file|s3|r2] [--gateway]
                     [--image-namespace <registry/namespace>] [--private-images] [--dir <repo>]
```

Writes `.hq/hosts/<id>.yml` for one host, checks it against the schema before writing, and
prints what is left for a person: the secrets to store, by name, and the commands to run. It
never overwrites.

A profile is one word: what you hand HQ. `docker` is the container engine on the machine `hq` runs on, `kind` a
kind cluster HQ makes in that engine, `ssh` a server you already have, and `hetzner` and `aws` a server HQ creates and
pays for in that cloud account, and `kubernetes` a cluster you already have, reached with your kubeconfig. `kind` and
`kubernetes` run pods with the `kubernetes` runtime, which is not built in this release, so both are refused with
that reason. Each profile writes `machine`, `runtime` and `transport`
([Host specs](hosts.md#machine-runtime-transport)).

With `--profile docker` or `kind` the id is `local` unless `--id` names another, so the file is `.hq/hosts/local.yml`. A
second person who adds their own computer to the same HQ gives it a name of its own (`--id bobs-laptop`).

| Profile      | The host                                                                                                                                                                                                                                                                                                                                              | Also needs                                                                                                                         |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `docker`     | The container engine on the machine `hq` runs on (experimental): no server, no zone, no ssh key, no registry and no token. The images are built on this machine with `host images`, every name is under `localhost` on `127.0.0.1` only, and the state stays in your config folder. Like the others, it has a `gateway:` block only with `--gateway`. | nothing; optional `--port` when 80 is taken, `--gateway`                                                                           |
| `kind`       | A kind cluster `host up` makes in that engine ([kind](hosts.md#a-kind-cluster-on-this-machine)): the same names, pods as Kubernetes objects; a gateway is declared but no verb runs it yet.                                                                                                                                                           | nothing; optional `--port`                                                                                                         |
| `kubernetes` | A cluster you already have, on any cloud or none ([a cluster you already have](hosts.md#a-cluster-you-already-have)): the engine reaches its API with your kubeconfig and creates nothing outside it; you create one wildcard record at the front door's address. No vendor account is named.                                                         | `--context`, `--zone`; optional `--load-balancer`, `--tls-secret`, `--cert-issuer`, `--allow-exec-plugins`, `--state file\|s3\|r2` |
| `ssh`        | A server you already run, on any cloud: the engine logs in over ssh, the server answers 80 and 443 itself, and you create one wildcard record. No vendor account is named.                                                                                                                                                                            | `--address`, `--email`; optional `--ssh-user`, `--state file\|s3\|r2`                                                              |
| `aws`        | One cloud account: the instance, its firewall, a static address, one wildcard record and the state.                                                                                                                                                                                                                                                   | `--region`, `--hosted-zone`, `--email`; optional `--instance-type`                                                                 |
| `hetzner`    | The reference host: no public port, web traffic through an outbound tunnel, ssh over a private network.                                                                                                                                                                                                                                               | `--account`; optional `--server-type`, `--location`, `--tag`                                                                       |

`--gateway` adds the `gateway:` block: the sign-in service the host runs, which every public name needs
(`--gateway-tag <release tag>` names the exact tag of the gateway image your HQ built; the default is the release of the engine you run).
`--managers <login,…>` (with `--gateway`) writes `defaultManagers`: who sets up the team's connectors. `hq setup host` takes the
first login of `--users` when it is not given, and a host with `gateway.tools` needs one named.
On `docker`, `--tailnet <tail1234.ts.net>` (with `--gateway`) writes `ingress: tailnet`: the gateway and the app are served to your tailnet over HTTPS by one device of their own ([`ingress`](hosts.md#ingress), experimental).
On `docker`, `ssh` and `aws` it also turns on `app.serve: host`, so the host serves the web app people sign in
through, out of the same image. The list it prints then replaces the sign-in secrets with two commands:
`setup github-app` creates the App and stores four of them, `secrets rotate GATEWAY_BROKER_SECRET` mints the
fifth.

`--image-namespace <registry/namespace>` writes `image.namespace`: the registry namespace your HQ's `Images`
workflow pushes to (`ghcr.io/acme`), which the host pulls both images from ([Build your images
first](quickstart.md#build-your-images-first)). Without it, in an HQ whose `origin` is a GitHub repository of yours, the
file names that repository's owner and signer and the token that reads its private packages. In an HQ with no such
repository it names the engine's own, whose images nobody else can pull, and the first step it prints is how to build yours.

`--image-signer <owner/name@branch>` writes `image.signedBy`, and is required with `--image-namespace`: the
repository and the branch whose `Images` workflow builds and signs the images (your HQ, `acme/hq@main`). The host checks each image's keyless
signature against that repository's `images.yml` on that branch before it runs it. `docker` builds its images on the machine and takes neither.

`--private-images` adds `image.pull`: the images the host pulls are private, so it stores a registry read token
(`ghcrPullToken`, a `read:packages` token) and logs in to the registry with it only while it pulls.

`--state` says where an `ssh` host keeps its state: a folder on this machine (`file`, the default),
or a bucket (`s3` with `--region`, `r2` with `--account`). A `docker` host takes `--state file`
or `--state ephemeral`, and its default is `ephemeral` where the `CI` variable is set, `file` elsewhere
([State](state.md)).

### `where`

```sh
hq where [--host <id>] [--skip-hosts] [--json]
```

One probe that says what this place can do, and which place to use. It is a probe, not a guess: it asks
what it reports.

| It asks                                                                                               | What it reports                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| each container engine, the default one and Podman                                                     | installed or not, whether it answers, rootless or rootful, its cgroup version, its compose; and whether a container starts: it runs `/bin/sh -c true` in the smallest images already on this machine (at most three, `--pull=never`, no network, removed at once), so an engine that answers and cannot start a container is told from one that can. With no image here, a container is not tried, and the report says so |
| the kubeconfig (`KUBECONFIG`, else `~/.kube/config`)                                                  | the current context, and whether the cluster's API answers one anonymous `GET /version` (any HTTP status is an answer; a `401` is the usual); nothing else of the file is read out                                                                                                                                                                                                                                        |
| the environment's `HTTPS_PROXY`, `NO_PROXY` and CA file (`SSL_CERT_FILE`, else `NODE_EXTRA_CA_CERTS`) | the proxy, printed with no credentials, and whether it is on this machine's loopback (a container then reaches it as `host.docker.internal`); the CA file's path and whether it can be read, never its content                                                                                                                                                                                                            |
| the hosts of `egress hosts` for `--host`, else for the host `hq init host --profile docker` writes    | whether each answers: one TLS handshake through the same proxy and CA, so a refusing proxy (`HTTP 403`), a name that does not resolve and a certificate the machine does not trust are told apart. A wildcard line is not a name and is not asked. The fleet's repositories are not in the list                                                                                                                           |
| the environment's markers                                                                             | whether the home folder survives (`CLAUDE_CODE_REMOTE`, `GITHUB_ACTIONS` with `RUNNER_ENVIRONMENT`, `CI`; none found is read as a machine that keeps it), and whether a browser can open this machine's addresses (a desktop, or a display, and no sandbox and no remote shell)                                                                                                                                           |
| the machine                                                                                           | the system and processor, whether the images are built for it, whether it has apt (what the sandbox setup needs), and `net.ipv4.ip_unprivileged_port_start`                                                                                                                                                                                                                                                               |

It ends with the place to use and the next commands, one of `docker` (the [profile](#profiles) of that name),
`kind`, `kubernetes` and `in-place` (`hq sandbox setup`, [Sandboxes without containers](sandboxes.md)), or
`none`; each place is listed with whether it fits here and whether this release builds it, and only a place
that fits and is built is recommended. In an agent's cloud sandbox (the platform's marker, or the record of a run of
the setup script) `in-place` comes first, since the machine ends with the session, and no host is asked unless `--host`
names one; `sandbox` in the report says what told it, and once the script has run the next commands are the ones that
use what it made. `--skip-hosts` does not ask the hosts (it is the slow part, a few
seconds, and the only one that leaves this machine for the internet). `--json` prints the whole report: the
facts, then `recommendation`. It changes nothing: nothing is pulled, written, signed in to or left running,
and it reads no store. It exits `0` whatever it finds; the report says what is absent.

### `profiles`

```sh
hq profiles [--json]
```

The six profiles as data, from the one table every other place reads (`init host`, the host spec's schema, the
doctor): each profile's shape (`machine`, `runtime`, `transport`), what it gives in this release (`gateway`,
`tailnet`, `podRun`, `gpu`: `yes`, `optional` or `no`, and the `arch` the images are built for), whether pods
run on it in this release (`built`), and the readiness `checks` [`doctor --host`](#doctor) runs for it. A host
spec is one of these shapes, or the schema refuses it. `--json` prints `{ "profiles": [...] }`, a shape that
changes only with a release. Reads nothing; exit `0`.

### `setup fleet`

```sh
hq setup fleet --repo <owner/name>[@<ref>] [--repo …] (--users <login,…> | --org <organisation>)
               [--workspace <owner/name>[@<ref>] …] [--default <owner/name>] [--dir <HQ folder>] [--write] [--json]
```

Several repositories in one HQ. In order: the fleet file (written, or given the repositories it does not list yet), the clones that are
missing (`fleet clone`), the repositories' skills (`skills sync`) and the sandbox script (`sandbox setup`). It names no server. Bare, it prints the
file or the change to it and does nothing. Run again after a failure, it goes on from there. It runs in your copy of `hq`; anywhere else
it prints the commands that make the copy.

### `init fleet`

```sh
hq init fleet --host <id> --repo <owner/name>[@<ref>] [--repo …]
                      (--users <login,login,…> | --org <organisation>)
                      [--workspace <owner/name>[@<ref>] …] [--default <owner/name>] [--dir <HQ folder>]
```

Writes `.hq/factory.yml`, the [fleet file](fleet.md) of a host that gives each engineer a pod, checks it
against the schema before writing, and prints what is left for a person. It never overwrites.

| Option                           | Meaning                                                                                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--host <id>`                    | The host spec the file names, `.hq/hosts/<id>.yml`. The file need not exist yet; if it does not, the steps say how to write it.                                     |
| `--repo <owner/name>[@ref]`      | A repository that gets a container. Repeat the option or give a comma list; at least one is required. The ref is a branch, `main` unless given (nothing is pinned). |
| `--workspace <owner/name>[@ref]` | A repository that is cloned into every pod and gets no container (`devcontainer: false`). Repeats the same way.                                                     |
| `--default <owner/name>`         | The repository a fresh pod shows first; one of the `--repo` entries. Default: the first.                                                                            |
| `--users <login,…>`              | Who may hold a pod, by login.                                                                                                                                       |
| `--org <organisation>`           | Who may hold a pod: the members of this organisation. Exactly one of `--users` and `--org` is required.                                                             |
| `--dir <folder>`                 | The HQ folder that gets the file. Default: `.hq`, in the current repository.                                                                                        |

The ssh ports are not written: they follow the entries' positions. The steps that follow are read
from what was written: a dev-container file for each container repository
([`init devcontainer`](#init-devcontainer)), the host spec if it is not there yet, the check with
`hq validate` (`--offline` reads no repository), and, when the host spec beside the file
has a `gateway:` block, installing the host's GitHub App on the repositories. The first step says to add the image
pipeline (`images.yml`, [the pipeline](standard.md#the-pipeline)) to the repository that holds the HQ and run it
before the first host: a host that comes up first has no image to pull. Exit `0` written, `1` refused.

### `init workflow`

```sh
hq init workflow --host <id> [--dir <repo>] [--ref <sha>] [--release <tag>]
```

Writes `orchestrator.yml` in `.github/workflows` of the repository that holds the HQ: the host's workflow, the one job
that calls the engine's reusable workflow with every host and pod action
([the quickstart, step 3](quickstart.md#3-the-workflow--one-job-that-calls-the-reusable-workflow)). Both pins, the
`uses:` line and `orchestrator_ref`, are one commit: `--ref`, else the release this engine checkout runs (the release
tag is written beside each), else the placeholder `REPLACE_WITH_RELEASE_SHA`, which [`doctor`](#doctor) reports.
`host:` is `./hosts/<id>.yml`, read beside the fleet file `.hq/factory.yml`.

The file is written once and is the host owner's from then on: no standard renders it and nothing rewrites it. It
never overwrites. The steps that follow name the host spec and the fleet file when they are missing, and the
Actions secret the workflow reads, `REPLICATOR_STATE_TOKEN`. Exit `0` written, `1` refused.

### `init devcontainer`

```sh
hq init devcontainer [--dir <repo>] [--name <repo name>] [--image <image> | --image-namespace <registry/namespace>]
                             [--port <label>=<number>[:public][:<health path>] …]
                             [--postgres] [--engine <range>]
```

Writes `.devcontainer/devcontainer.json` for one repository: the standard file, with the block the
engine reads under `customizations.orchestrator` ([the dev-container file](devcontainer.md)). It is
read back through the same reader `validate` uses before anything is written, and it never
overwrites.

| Option                                        | Meaning                                                                                                                                                                                                                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dir <repo>`                                | The repository's folder. Default: the current folder.                                                                                                                                                                                                                           |
| `--name <repo name>`                          | The repository's short name: lowercase letters, digits and single dashes. Default: the folder's name, lowercased and dashed.                                                                                                                                                    |
| `--image <image>`                             | The image the container runs. Default: the base image, which holds none of the repository; replace it with the image the repository's own build makes.                                                                                                                          |
| `--image-namespace <registry/namespace>`      | Where your HQ's images are: `image` becomes `<namespace>/factory-base:<float>`. Not with `--image`. Without either, the file names the images of the HQ it runs in, or the engine's own where there is none, and says so.                                                       |
| `--port <label>=<number>[:public][:<health>]` | A forwarded port. Repeat for several; the first is the default port. `public` makes it reachable from a browser at its hostname; `<health>` (a path starting with `/`, the default port only) is probed after provision and must answer HTTP 200. Default: `web=3000:public:/`. |
| `--postgres`                                  | Adds the container's own database (`services.postgres`).                                                                                                                                                                                                                        |
| `--engine <range>`                            | The engine versions the file is written for. Default: the running engine's major version. A range the running engine is outside of is refused.                                                                                                                                  |

Exit `0` written, `1` refused. The steps that follow are read from the ports and options given:
what `public` and `health` mean for them, replacing `image` when none was given, and the
`validate --host` check.

### `secrets import`

```sh
hq secrets import --host <id> (--env-file <file> | --from-env) [--map <secret>=<VARIABLE>,…]
                          [--dry-run] [--overwrite] [--mint]
```

Stores every secret the host's spec asks for that a private `NAME=value` file holds, so a
credentials file another tool wrote reaches the host's store without a value passing through a
terminal. The file must be readable by you alone (`chmod 600`). A secret is looked up under its
own name, its upper-case form (`hetznerToken` is `HETZNER_TOKEN`) and the usual variable names
of its vendor; `--map` names any other. A secret already stored is kept unless `--overwrite`.
Only names are printed. Exit `1` when a required secret is in neither the file nor the store.

`hq secrets schema --host <id>` prints the same names as a [varlock](https://github.com/dmno-dev/varlock)
`.env.schema`, each marked `@sensitive`. Keep it beside the repository and `varlock scan` (it runs in `pnpm run verify`
and, for staged files, in the pre-commit hook) fails when the value of any of those credentials, set in your shell,
turns up in a file of the tree. The schema holds names, never a value, and the values stay in the host's store.

`--from-env` reads the variables of the running process instead of a file, under the same names
(`HCLOUD_TOKEN`, `CLOUDFLARE_API_TOKEN`, `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_CLIENT_SECRET`,
`GHCR_PULL_TOKEN`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`): export the few keys your host
needs in the shell that runs the verb, and nothing is written to disk. Any variable of that name in the
shell is stored, your own session's `AWS_*` keys included, so use `--dry-run` first to see which names it
would take. `--mint` also generates the
gateway secret the engine makes itself (the broker key) when the store does not hold it, and never
replaces one it does.

### `setup github-app`

```sh
hq setup github-app --host <id> [--org <organisation>] [--name <app name>] [--page <https url>]
hq setup github-app --host <id> --sealed < sealed.txt
hq setup github-app --host <id> --print
```

Creates the one GitHub App the host's gateway acts as, from the host spec, in two halves that need no browser
on the machine that runs the engine, so the same two steps work from a laptop, a server, a runner and an
agent's sandbox. The first opens the host's inbox and prints `app setup link: <link>`: you open the link on
any device (a phone will do), the project's App page shows what the App will ask for, sends you to GitHub to
approve it and, on the return, shows the one-time code sealed to the host's inbox. `--sealed` reads that
sealed text from standard input, exchanges the code and stores the App's id, private key and sign-in client
under the names the host's `gateway:` block reads. Only names are printed. The code is only ever taken
sealed: whoever reads a bare code first can take the App's key. An App already in the store is left alone
and no link is made. `--print` shows the manifest and where it is posted, and changes nothing.

The App asks for what the gateway hands out and nothing else: contents (a developer container pushes),
actions and issues (its other scopes), metadata, and organisation members only on a host that admits people
by organisation. It is never given the Workflows permission. It subscribes to no event and has no webhook.
`--org` creates it in an organisation you administer; without it, in your own account. In the host workflow
both halves are the action `setup-github-app` with `app_purpose` set to `signin`
([Set everything up from a phone](hosts.md#set-everything-up-from-a-phone)).

`hq setup github-app --host <id> --check [--fleet <.hq/factory.yml>]` checks where the App is installed: it signs as
the stored App and asks GitHub, for each enabled repository of the fleet, whether the App is installed there. It
prints `installed` or `missing` per repository and the link to install it, and exits `1` while one is missing. It
reads nothing of the repositories and changes nothing.

Two things stay yours, and the command prints both: install the App on the repositories a
developer container may push to, and, only if people sign in from a terminal, tick "Enable
Device Flow" on the App's settings page (there is no way to set that from a command).

| Flag                 | What it does                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `--print`            | Shows the App that would be created, where it would be created and the names it would store. No change.   |
| `--code <code>`      | For a machine with no browser: take the `code` from the address GitHub sends you back to, and pass it in. |
| `--name <name>`      | The App's name (GitHub requires it to be unique). Default: `<host id>-orchestrator`.                      |
| `--github-url <url>` | A GitHub server of your own instead of github.com.                                                        |

### `setup app`

```sh
hq setup app link   --host <id> --purpose <replicator|release> --repository <owner/name>
                    [--org <organisation>] [--name <app name>] [--page <https url>]
hq setup app accept --host <id> --purpose <replicator|release> --repository <owner/name>
                    [--org <organisation>] [--name <app name>] [--page <https url>]   # sealed code on stdin
```

Sets up the GitHub App a release workflow reads from the host's store, with one approval and no
pasted secret. Each purpose holds a fixed set of permissions on the one `--repository` and nothing else:
`replicator` pushes a replica (a published copy) with **Contents: read and write**, **Metadata: read**,
**Workflows: read and write** and **Actions: read and write**, and `release` moves release tags with
**Contents: read and write** and **Metadata: read**. [GitHub Apps](github-apps.md) says why each is needed and
how to fix a missing one. The App is stored as `<purpose>AppId` and `<purpose>AppPrivateKey`.
The host's own sign-in App is a different thing ([`setup github-app`](#setup-github-app)).

`link` says where the purpose stands and prints the one next step. A stored App that works prints
`app verified:` and exits `0`. A stored App that is not installed prints `app install needed:` and
the install link, and exits `1`. Otherwise it opens the host's inbox ([`secrets inbox`](hosts.md#store-a-secret-from-a-phone))
and prints `app setup link:`, a link that opens the manifest form pre-filled. `accept` takes the
sealed one-time code the page hands back, exchanges it with GitHub, stores the two names (never
printed), replaces the inbox key, and then verifies: it signs as the App, finds its installation on the
repository, mints a token limited to that repository and to exactly the purpose's permissions, and
reads the repository with it. Each run prints the permissions it expects (`app permissions:`). A failure
names its reason (key not accepted, not installed, permission missing, token wider than asked,
repository unreadable); a missing permission is named with its access and fixed by accepting the App's
updated permissions on its installation page. The App stays stored when only the install is missing; install it, then
run `link` again.

[Setting up a GitHub App from a phone](hosts.md#set-up-a-github-app-from-a-phone) has the whole
walk-through and why the code is only taken sealed.

### `setup plan`

```sh
hq setup plan --host <id> [--json]
```

Lists the credentials the host's spec reads that are not stored yet, so nobody works the list out by
hand. The names are the spec's own; the store is asked for names only, so no value is read, printed or
logged. Each missing credential is grouped by who acts:

- **The engine does it**: the root key of a server the engine creates, and the gateway's broker key
  (`secrets rotate`).
- **One approval in your browser**: the host's GitHub App ([`setup github-app`](#setup-github-app)).
- **On your server**: the key pair the engine logs in with, for a server you already run.
- **In a vendor's console**: a token you create, with the permissions to give it and no more. Put the
  values in a private file and store them with [`secrets import`](#secrets-import).

Exit `0` when every required credential is stored, `1` while one is missing. When the store cannot be
read (for example the state token is not set), every credential is listed as not yet stored and the
reason is printed.

### `setup tailnet-policy`

```sh
hq setup tailnet-policy --host <id> [--ports <a-b>] [--check]
```

Prints the tailnet policy fragment the host spec implies: people reach pods on the pods' ssh ports
(default `2201-2299`) and mosh, and the host's ssh is reachable by people and the runner. Nothing in it
has the host or a pod as a source, because a container that can start a connection to your machines is a
way back into them. Merge it into your tailnet's policy yourself: the engine never writes it.

`--check` reads the live policy with the host's own OAuth client (it needs the `policy_file` read scope)
and exits `1` while a rule lets the host or a pod open a connection on its own, a wildcard source
included. With one shared tag the host and the pods cannot be told apart, so the check says so; give pods
their own with `access.tailscale.podTag` (a device keeps the tag it joined with until it joins again).

Several teams on one tailnet print one fragment for all of them:

```sh
hq setup tailnet-policy <.hq/factory.yml> --against <.hq/factory.yml>... [--ports <a-b>] [--check]
```

Each fleet file names its team's policy group (`access.tailscale.group`) and its pod tag in its host spec. The
fragment gives each team's group reach to that team's pods and its host's ssh, and nothing across teams. The
command refuses, naming both teams and the field, when two teams share a group or a tag, or a team has no group
or no pod tag. `--check` prints one block per team and exits `1` when a rule is missing, when a rule lets another
team's group (or every member, or `*`) reach a pod tag, or when a host or a pod can start a connection. A host
that is a node of a gateway cluster also gets one rule that lets its tag reach the cluster port of the other
nodes, and nothing wider. [Several teams on one tailnet](hosts.md#several-teams-on-one-tailnet) has an example.

### `setup host`

```sh
hq setup host --profile <name> [--host <id>] [--approve <digest>] [--json] [<init host flags>] [<init fleet flags>]
```

One resumable run from nothing to a host. (`hq bootstrap` is the same verb under its older name.) Without `--host` it takes the host the fleet
file names, or the usual id for the profile. A fleet file with no `host:` line is given one. It goes through the verbs above in order and stops wherever
a person must act, saying who, what and how:

1. **The files.** `.hq/hosts/<id>.yml` and `.hq/factory.yml` must exist. With `--profile …` (the `init host`
   flags) or `--repo …` (the `init fleet` flags) the missing file is written, never over a present one.
2. **They parse.** The host file and the fleet file are read offline.
3. **The credentials only a person can give**, as in [`setup plan`](#setup-plan): names and who acts,
   never a value. The run stops here until the store holds every required one.
4. **The preview.** The host's plan ([`plan host`](#running-hosts-pods-and-the-fleet)) is shown with a
   digest of it.
5. **The approval.** `--approve <digest>` names the digest a person read. A digest that is not the
   current plan is refused, and a plan that changes after an approval withdraws it.
6. **The host.** It is created by the owner's own run (`host up` where the state token is held, or the
   workflow's `host-up` action), never from here. Run it again to see it appear.

Exit `0` once the host exists, `1` while a person must act or an approval was refused, `2` with neither
`--profile` nor a host to go on with. `--json` prints the report: the state, the problems, the credentials still needed (names only),
the digest and what to do next.

What it remembers between runs is one file, `.orchestrator/bootstrap/<host>.json`: the state and the
preview's digest, written with mode 0600 in a folder that ignores itself. A run that finds the file in a
state other than the one it started from refuses to overwrite it. Delete the file to start again.

### `team`

```sh
hq team list [--fleet <file>] [--json]
hq team add <login> [--write] [--json]
hq team remove <login> [--write] [--json]
```

Who may hold a pod, as the fleet file says it ([`access`](fleet.md#access)). `add` and `remove` edit the lists of logins and leave every other byte as it
was; bare, they print the change. Where an entry admits a GitHub organisation there is no list to edit, and they say so. `remove` refuses to
empty a list, and says what the next `fleet sync` does with the person's pod. They change one file and no host.

## Running hosts, pods and the fleet

These verbs act on the host owner's files: a host spec (`.hq/hosts/<id>.yml`) and a fleet file
(`.hq/factory.yml`). The [quickstart](quickstart.md) runs them from a workflow.

| Verb                                                                                                                                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validate [<file>] [--host <ref>] [--offline] [--siblings] [--json]`                                                                                                  | Checks a fleet file or a dev-container file (which needs `--host`). `--offline` reads no repository; `--siblings` reads each from its checkout next to the fleet file. A fleet of several hosts (`hosts`) is checked host by host and every line names its host.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `validate [<file>] --against <file>... [--json]`                                                                                                                      | Reads two or more fleet files and the host specs they name and refuses what the teams cannot share: the pod project, the tailnet device, public names, the state stack, host names and the gateway cluster prefix and key. Names both files and the field. Exit `1` on a clash.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `plan [<file>] --user <login> [--host <ref>] [--entry <owner/name>] [--offline] [--json]`                                                                             | Renders what a developer's container or pod would be, without changing anything.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `plan host <id> [--json]`                                                                                                                                             | Previews the host's resources behind the DNS gate. No apply. A spec whose machine is over its [`budget`](hosts.md#budget-optional) is refused first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `host up\|converge --host <id> [--fleet <file>] [--sysbox]`                                                                                                           | Creates the host, or brings a running one up to date. On a host that is this machine both apply the host's stack (the proxy, its network and its file) before the converge. With a gateway block, the fleet file says who may sign in. `host up` refuses a spec whose machine is over its [`budget`](hosts.md#budget-optional) before it creates anything.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `host up --host <id> [--ttl <duration>]`                                                                                                                              | For a host that is the machine the command runs on (`transport.provider: local`) with `state.orchestrator.backend: ephemeral`: the runner, the host and its state end together. The host also has its own end: before anything is created it writes `expires_at` (now plus `--ttl`: `45s`, `90m`, `2h` or `1d`, at most `7d`, default `4h`) in the host's folder and starts a timer on the machine, not a child of the job. At that moment the timer removes the scratch folders of `pod run`, stops (never removes) every container of the host, and records `expired`; a job that is killed or cancelled leaves nothing running past it. `--ttl` on a host whose state is not `ephemeral` is refused. Running it again moves the moment; `host down` ends the timer. The timer needs `flock` and `setsid` (Linux).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `host down --host <id> (--yes \| --dry-run)`                                                                                                                          | Removes the host, and refuses to run without `--yes`. `--dry-run` lists the steps and changes nothing. On a host that is this machine it is refused while a container is provisioned, and removes the proxy, its network and its file; the images stay. On a server you already had it does the same over ssh and removes the credentials it put there; the server stays. On a host whose state is `ephemeral` it also ends the host's expiry timer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `host diagnostics --host <id>`                                                                                                                                        | Read-only logs of the tunnel, the proxy and the gateway.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `gateway backup --host <id> [--file <archive.tar.gz>]`                                                                                                                | Copies the gateway's data (every workspace, board and sign-in, and the tools server's accounts, connectors and automations) off the host into a new file only you can read, with the gateway stopped for the copy ([Backing up and restoring the gateway](known-limits.md#backing-up-and-restoring-the-gateway)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `gateway restore --host <id> --file <archive.tar.gz> [--replace]`                                                                                                     | Puts a backup in place of the gateway's data, on the same host or another, and waits for the gateway to report healthy. A gateway that already holds data is refused unless `--replace`, which first keeps what it replaces in a `-replaced.tar.gz` file beside the archive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `host move --from <id> --to <id> [--fleet <file>] [--without-docker-data] (--yes \| --dry-run) [--json]`                                                              | Moves the gateway and every pod of one host to another host of the same fleet, in steps it keeps a record of (planned, target up, frozen, copied, cut over, verified) so a run that stopped is run again with the same command. Copies the stored values the second host needs (the broker secret, the connect key, the GitHub App's values, each person's own), the gateway's data and each pod's volumes with a digest checked on both ends, then provisions the pods there. It stops the first host and never deletes on it. Prints the DNS records, the GitHub App's callback URL and the new `hq login --server`. `--dry-run` reads the first host and, when it is up, the second, and stops nothing ([Moving a host](moving-hosts.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `host move --from <id> --to <id> --unfreeze --yes`                                                                                                                    | Starts again the containers the move stopped on the first host: going back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `host trust --host <id> [--fingerprint SHA256:…]`                                                                                                                     | Records the host's ssh host key in the store in place of the recorded one. The first connection to a host records its key and every later one is checked against it; a changed key is refused until you run this (after a rebuild outside `host up`). `--fingerprint` takes what `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` prints on the host and records nothing when the host answers with another key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `host images --host <id>`                                                                                                                                             | Builds the host's images on this machine, from the engine's own sources, for a host that is this machine and names its images under `localhost/` (`image.namespace: localhost/hq`). Such images are never pulled: the pods and the gateway run what this verb built. A host whose images come from a registry is refused; its images are built by your image pipeline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `egress hosts --host <id> [--fleet <file>] [--devcontainer <file>] [--json]`                                                                                          | Prints every host name the host needs to reach, one per line, ready to paste into an allowlist: the downloads of `images/sources.json` and of every Feature's own pin file (`--devcontainer` limits them to the Features that file asks for) when the host builds its images on this machine, the registries of every image it pulls with the hosts they serve layers from, the fleet's repositories, the gateway's, what a pod reaches through its egress proxy by default, what the ingress and the private network reach (a tunnel's edge, an ACME authority, the tailnet's control plane and relays), the apt repositories the engine installs from on a server it owns, and the engine's provider plugins. `--json` says why each host is there. Names that are this machine are never listed; a `*.` line is a wildcard. Reads no store.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `features list [--json]`                                                                                                                                              | Prints the Dev Container Features the engine ships (`images/features/src`), with their versions, default options and the engine switch each turns on ([Features](devcontainer.md#features)). Reads no store.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `features build --devcontainer <file> --host <id> [--tag <ref>] [--from <image>] [--print]`                                                                           | Builds, on this machine, the image of exactly the Features the file asks for: the slim base (or `--from`) plus those Features, one layer each, tagged as the file's `image` or `--tag`. Behind the machine's proxy it builds the way `host images` does. `--print` prints the Dockerfile it would run (`FROM` the image `--from` names, else the host's `factory-slim` image, then each Feature) and builds nothing, needs no `--tag` and no host (`--host` only chooses the slim image's name): a host reached over ssh is refused for the build, so build there with your image pipeline from that Dockerfile.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `sandbox setup [--fleet <file>] [--workspace-root <dir>] [--platform claude-code\|codex\|antigravity\|github-actions] [--out <file>] [--json] [--pins]`               | Renders the setup script of a sandbox that has no container runtime: the fleet's repositories cloned, the Features' install scripts run (embedded in the script), the local SQL database from the system's package archive, each repository's env file (mode 0600, the secrets read by name from the sandbox's environment) and its lifecycle hooks, as ONE idempotent script on stdout, or in `--out`. The limits (no isolation between the repositories, no egress proxy of ours, one person) where the script goes on each platform, the hosts the environment has to allow and the secrets its platform holds are printed beside it, on stderr; no platform's settings are written. With `--platform antigravity`, `--out` writes that platform's environment file instead of the script. The script takes `--start`, `--in <repository> <command>`, `--up <repository>` and `--down <repository>`; while it runs it asks `--pins` which images and release its services are. The script also installs the HQ's own command (`pnpm install`), links the siblings' skills and writes the pointer files of the folder above; a repository that is not cloned, or whose secrets the environment does not hold, is left for later and the rest goes on (exit 0; a setup that fails is named and exits 1), and `hq status --brief` says what is left. A repository that is not checked out when the script is rendered is an error that names it. Reads the fleet file and the checkouts, no host and no store. See [Sandboxes without containers](sandboxes.md). |
| `sandbox pointers --dir <folder> [--fleet <file>] [--dry-run] [--json]`                                                                                               | Writes, in the folder a session starts in when it holds several repositories (a platform that clones every selected repository into one folder starts above the HQ), the files that point every tool at the HQ: `AGENTS.md` and `CLAUDE.md` (the HQ is `./<name>`), the Claude `settings.json` (the HQ's hooks, run from the HQ's folder, and its deny rules), `.claude/skills` (a link to the HQ's) and `.gemini/settings.json`. What it wrote is recorded in `.hq-pointers.json`, so a second run rewrites only its own files and never a person's. Nothing is written in the HQ's own folder. See [Sandboxes without containers](sandboxes.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `host cost --host <id> [--json]`                                                                                                                                      | What the host's machine may cost in a month at most: the rate for its place and size in `budget.hourlyUsd` times 730 hours, plus its disk at `budget.diskUsdPerGbMonth` where the cloud bills it apart, held to `budget.monthlyUsd`. Reads the host spec only. Exits 1 when `plan host`, `host up` and the other verbs that apply the spec would refuse it ([`budget`](hosts.md#budget-optional)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `host outputs --host <id>`                                                                                                                                            | Prints the stack's outputs as JSON, never decrypted — what the outputs gate reads.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `container provision\|sync\|teardown\|purge --host <id> --user <login> [--repo <file>] [--entry <owner/name>]`                                                        | A developer's container or, with a `pod:` block, their whole pod. `purge` alone removes volumes. `sync` takes `--branch`; `teardown` and `purge` take `--by <admin>`, and `--dry-run` for a single container on a host that is this machine, which lists every container, network and volume the removal would delete or keep (a pod refuses it: its members have no preview yet). `provision --from-checkpoint <id>` starts the container (in a pod, the checkpoint's member) from one of the person's checkpoints, and is refused where that container or its clone or database volume exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `container access-check --host <id> --user <login> [--repo <file>] [--entry <owner/name>]`                                                                            | A read-only preflight of the pod's access to its repositories.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `container select --host <id> --user <login> --repo <file> --entry <owner/name>`                                                                                      | Moves the pod's public name and port 22 to one member. Restarts nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `container shell --host <id> --user <login> --repo <file> [--entry <owner/name>] [-- <command…>]`                                                                     | On a host that is this machine (`transport.provider: local`), opens a login shell in the container with `docker exec`, as the repository's user, in the clone. Without `--entry`, the pod's selected member. Refused on any other host: reach those over ssh.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pod storage remove <repository> --host <id> --user <login> [--confirm "remove <repository>"] [--repo <file>] [--json]`                                               | Deletes the volumes a repository left in the pod when it was taken out of the fleet: its files and databases, with no backup. Without `--confirm` it lists them and changes nothing. Refused for a repository still in the fleet, or while a container uses one of the volumes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `container cache prune --host <id> [--json]`                                                                                                                          | Removes the host's package-manager cache volumes ([`cache`](devcontainer.md#package-manager-caches)) that no container uses, and lists the ones in use. Speed only: the next install fills a new one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pod run --host <id> --user <login> [--repo <file>] [--entry <owner/name>] [--env <NAME>]… [--install] [--download <glob>]… [--junit <glob>]… [--json] -- <command…>` | Runs a command on this machine's uncommitted work tree in the pod, and exits with its exit code ([`pod run`](#pod-run)). `--plan` lists the files it would send.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pod sleep --host <id> --user <login> [--repo <file>] [--json]`                                                                                                       | Puts your pod to sleep now: every container of it but its network one stops, nothing is removed. Only where the fleet sets [`sync.sleep`](fleet.md#pods-that-sleep).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `pod wake --host <id> --user <login> [--repo <file>] [--json]`                                                                                                        | Starts a pod that sleeps. An ssh connection, `container provision`, `container sync`, `container select` and `pod run` wake it too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `pod keep-awake --host <id> --user <login> [--for <duration>] [--repo <file>] [--json]`                                                                               | Your pod does not sleep for that long (`90m`, `4h`, `2d`; default `4h`, at most `7d`), and wakes if it slept. `--for 0` ends it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `fleet sleep --host <id> [--json]`                                                                                                                                    | Which pods sleep, when each was last in use and by what, when it goes to sleep if nothing uses it, and the last lines the host logged about it. Reads only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `host wake --host <id>`                                                                                                                                               | Starts a server that stopped itself because every pod on it slept ([`sync.sleep.stopServer`](fleet.md#pods-that-sleep)), and waits until it answers. Needs the host's AWS keys.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pod runs [--run <id>] [--json]`                                                                                                                                      | The runs recorded in `.hq/runs/`, newest first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `container checkpoint --host <id> --user <login> --repo <file> [--entry <owner/name>]`                                                                                | Saves one developer container (a pod's `--entry` member, else its selected one) in the host's state home: what it changed in its image (an image commit), its clone and its database, in the gateway backup's format. The container is stopped for the copy and started again. At most 5 per person ([Pod checkpoints](moving-hosts.md#pod-checkpoints)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `container checkpoint list\|delete --host <id> --user <login> [--json] [--id <checkpoint>]`                                                                           | Lists a person's checkpoints in the host's state home, or removes one (`delete --id`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `fleet sync --host <id> [--fleet <file>]`                                                                                                                             | Converges every container on the host from the fleet file. Never restarts a running container. In a fleet of several hosts it converges the pods placed on that host and leaves a pod found on another owner's host as it is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `fleet status [--host <id>] [--fleet <file>] [--offline] [--no-records] [--drift-dir <dir>] [--json]`                                                                 | Every entry's owner, kind, commit, and how many pods hold it; `--drift-dir` adds each repository's last drift result per stage. Reads only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `resources destroy --host <id> --name <resource>`                                                                                                                     | The only verb that empties and deletes a bucket.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `secrets inbox open --host <id> (--name <NAME>[,…] \| --missing)`                                                                                                     | Stores a one-time key in the host's store and prints its public key, the key's fingerprint and a seal link: the seal page with a field for each name (`--missing`: every console credential the host still needs). The page shows the same fingerprint and seals only after you tick that it matches. It seals in the browser and shows the sealed text to copy. The key is bound to the names, and takes text for them only, within the hour.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `secrets inbox accept --host <id>`                                                                                                                                    | Reads the sealed text from standard input (it opens for whoever holds the key in the link, so it goes only to your own agent or workflow), opens it with the stored key, checks every name (it must be one the link asked for, and a name that already holds a value is refused without `--overwrite`), stores all or none, and replaces the key, so the same text works once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `secrets set <NAME> --host <id> [--developer <login>]`                                                                                                                | Stores a host secret; the value is read from standard input. `--developer` stores it as that developer's own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `secrets import --host <id> (--env-file <file> \| --from-env) [--mint]`                                                                                               | Stores the host's secrets from a private file ([Starting a host](#starting-a-host)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `state key --out <file>`                                                                                                                                              | Writes a new age identity (mode `600`, never over a file) and prints its recipient, for the machine a state is carried to ([State](state.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `state export --host <id> --recipient <age1…>[,…] --out <file>`                                                                                                       | Writes the host's state and secret store as one file sealed to the recipients: nobody without one of their identities opens it. Prints the secret names, never a value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `state import --host <id> --in <file> (--identity <file> \| --identity-env <NAME>)`                                                                                   | Opens such a file and writes the state into the backend the host spec names here, all or nothing; refuses an object already there with other bytes, then reads every secret name back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `state move --host <id> --to file\|ephemeral\|r2 [--account <id>]`                                                                                                    | Copies the state to another backend, reads the secret names back from it, then rewrites the spec's `state` block. The source is left in place.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `setup github-app --host <id> [--org <organisation>]`                                                                                                                 | Prints a link that creates the gateway's GitHub App with one approval in a browser on any device; `--sealed` stores it ([`setup github-app`](#setup-github-app)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `setup app link --host <id> --purpose <purpose> --repository <owner/name>`                                                                                            | Verifies a stored release App, or opens the inbox and prints the one link that creates it ([`setup app`](#setup-app)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `setup app accept --host <id> --purpose <purpose> --repository <owner/name>`                                                                                          | Reads the sealed one-time code from standard input, stores `<purpose>AppId` and `<purpose>AppPrivateKey`, and proves a one-repository token can read the repository.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `setup plan --host <id> [--json]`                                                                                                                                     | Lists the credentials the host still needs and who gets each ([`setup plan`](#setup-plan)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `setup tailnet-policy --host <id> [--ports <a-b>] [--check]`, or `<.hq/factory.yml> --against <.hq/factory.yml>...` for several teams                                 | Prints the tailnet policy fragment the host implies; `--check` fails while a rule lets the host or a pod start a connection ([`setup tailnet-policy`](#setup-tailnet-policy)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `bootstrap --host <id> [--approve <digest>] [--json]`                                                                                                                 | One resumable run from nothing to a host: writes the missing files, lists the credentials a person must give, previews, waits for an approval of that preview ([`setup host`](#setup-host)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `secrets remove <NAME> --host <id> [--developer <login>] [--confirm "remove <NAME>"]`                                                                                 | Deletes one stored host secret for good. Without `--confirm` it says what it would delete and changes nothing. Refused while the host spec names the secret. With `--developer`, type the stored name, `remove <NAME>__<LOGIN>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `secrets list --host <id> [--stale <days> [--strict]] [--json]`                                                                                                       | The names the host's store holds, never a value. `--stale <days>` lists only the values stored longer ago than that, with their ages, and apart the names of unknown age (stored before the record of when a value was stored existed: never counted as stale). `--strict` exits `1` when any is stale. `--json` adds `storedAt` and `ageDays` to each. See [what is recorded](hosts.md#secrets).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `secrets schema --host <id>`                                                                                                                                          | The host's credential names as a [varlock](https://github.com/dmno-dev/varlock) `.env.schema`, every one `@sensitive`; names only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `secrets rotate <NAME> --host <id> --yes`                                                                                                                             | Mints a fresh gateway secret and stores it; never printed. Invalidates every pod's broker capability, so it needs `--yes`. With `--overlap` (broker key only) the old value is kept as a previous key the gateway still verifies under, so nothing is signed out; `--finish` removes it once every pod has been provisioned again. `--overlap` and `--finish` take no `--yes`, and not together. See [Rotating without signing everyone out](hosts.md#rotating-without-signing-everyone-out).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `tailnet cleanup --host <id> --names <a,b,…>`                                                                                                                         | Removes exactly the named device registrations from the private network.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Exit codes follow the table at the top: `1` for a refused or failed run, `2` for a missing
`--host`, `--user`, `--entry` or `--name`.

### `pod run`

`pod run` tests a change before it is committed. It sends this machine's work tree into the pod, runs one
command there, streams its output and exits with the command's exit code:

```sh
hq pod run --host dev-host --user alice --repo .hq/factory.yml --plan
hq pod run --host dev-host --user alice --repo .hq/factory.yml --entry acme/app -- pnpm test
hq pod runs
```

- **What is sent** is what `git ls-files --cached --others --exclude-standard` lists at the top of the work tree
  (`--dir`, else the current folder): tracked files with their uncommitted bytes, and untracked files git does not
  ignore. Files and symbolic links travel; a deleted file and a submodule do not. `--plan` lists the files and
  sends nothing (with `--json`, the list).
- **Guards.** A tree over 64 MiB or 20,000 files is refused unless `--allow-large`; one where 20 or more tracked
  files and over a quarter of them are gone from the disk is refused unless `--allow-deletions`.
- **Where it runs.** The tree goes as one tar over the host transport into a folder of its own,
  `/workspace/.runs/<id>` in a pod (`.runs/<id>` beside the clone in a single container). The clone in the pod is
  never written. The command runs there as the repository's user, in a login shell with the member's env file
  sourced, under the pod's one run lock: a second run, from any member, waits for the first, up to 30 minutes.
  The folder is removed after the run unless `--keep`. Nothing of a run is done as root in the container: the
  repository's user owns `.runs` and its lock, and a run refuses to start when either is a symbolic link or
  another user's, so a link planted there cannot send a privileged step elsewhere.
- **The folder holds what git lists: no `node_modules`, no `.git`.** A command that needs the project's
  installed dependencies (`vitest`, `jest`, a build tool) fails with "command not found" in a bare folder. `--install`
  runs the member's own `updateContentCommand` (its dev-container file's install step, the one `container sync` runs)
  in the run folder first, as the same user, under the lock; where the member keeps a package-manager cache (`cache`,
  [devcontainer.md](devcontainer.md#package-manager-caches)) the install reads from that volume. A
  failing install ends the run with the install's exit code and the command does not run (the record says so); a
  member with no `updateContentCommand` is refused with `--install`. Without `--install`, the command runs as it is.
- **Stopping a run stops it in the pod.** Ctrl-C, an MCP cancel of `pod_run`, the engine killed, or a cut transport
  stops every process of the run in the container (a run still waiting for the lock included, which then never
  starts) and removes its folder, and the lock is free. A process a command leaves running when it ends is stopped
  with it.
- **Variables pass by name.** `CI` and `NODE_OPTIONS` when they are set here, and each `--env` name (or prefix,
  written `PREFIX_*`). Their values travel inside the transport's own input and on into the run's standard input, where
  the run's shell reads them before the command starts: never an argument, never a file. A name the container or the engine sets
  (`PATH`, `HOME`, `FACTORY_*`, `GATEWAY_*`, `HQ_*`, …) is refused.
- **Results.** Files matching `--download` (a glob inside the run folder) come back into `.hq/runs/<id>/` on this
  machine, up to 64 MiB. Files matching `--junit` come back too and are counted here: tests, failures, errors,
  skipped and the names of the failed cases. The record is `.hq/runs/<id>.json` (`pod runs` lists them;
  `.hq/runs/` is ignored by git).
- **Exit code.** The command's own. A run that could not start (a refused tree, a stopped container, the lock
  held too long) exits `1` and the command did not run.

The board client's MCP server (`hq mcp`) offers the same to an agent: the `pod_run` tool runs this verb and
returns the record and the end of the output, and `pod_status` returns the recorded runs. With `post` (a
channel) or `re` (a message id) `pod_run` posts the run's one-line summary to the board: the exit code and the
JUnit counts with the failed names, never a report's own text.

## Ready

```sh
hq ready [--json] [--check] [--setup] [--wait <seconds>]
```

The first command of a session, on every platform and in every layout. It needs plain Node and nothing installed
(`node packages/hq/bin/hq.mjs ready` in an HQ whose packages are not there yet), and no hook has to have run. It

1. finds the HQ: at or above the folder you are in, one level below the folder the repositories are cloned into, or beside the
   repository you are in; when two could be meant it names both and picks neither;
2. installs the HQ's own packages when they are missing, and turns its git hooks on;
3. in a sandbox, runs `.hq/sandbox-setup.sh` in full when it never ran here, stopped, changed, or can now set up a repository
   it left (one that was added to the session or cloned since, or whose secret is set now), and else starts its services.
   The script clones what git can reach, so after adding a repository this command is the only one to run. A run of the
   same script that failed is not repeated. `--setup` runs it on a platform `hq` does not know;
4. says of each repository of the fleet what it is, and for one that is not ready the next step.

| State             | Means                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------- |
| `ready`           | Checked out and, in a sandbox, set up                                                       |
| `setting-up`      | The setup script is still running (`--wait`, 100 seconds unless you say otherwise, is over) |
| `not-checked-out` | In the fleet file and not here; in a sandbox the platform may have to be given it first     |
| `missing-secret`  | Its env file needs values this environment does not hold; their names, never a value        |
| `not-set-up`      | Checked out, and the setup script has not set it up (only `--check` leaves one like this)   |
| `failed`          | The setup script failed for it; the reason and the log's path                               |

`--check` reports and changes nothing. `--json` prints one object, the same from every folder of a layout:
`{ version, ready, hq: { repository, root }, sandbox: { platform, setup, log }, why, next, notes, repos: [{ name, dir, state, why, next }] }`.
It exits `0` when this HQ can be worked in, whatever a person still has to add, and `1` when there is no HQ, or its setup or a
repository's failed.

## One change over several repositories

```sh
hq change [--json] [--offline]
hq change test -- <command> [args...]
hq change check [--json]
```

`change` shows one piece of work that spans repositories as one. For every repository that holds a commit or an edit its trunk does not, it
prints the branch, the commit, how far it is from the trunk (as last fetched; it fetches nothing), whether the commit is pushed, its pull request and
the state of its checks. GitHub is asked through `gh` with your own sign-in; `--offline` asks nothing. A check that could not be read is
`unknown`, never `passed`.

`change test` runs your command once, where you stand, and exits with its exit code. It records which commit every repository was at, so `change` can say
whether the commits that are here now were tested together, or which repository moved since. It counts for exactly those commits: a run over
an edit that is not committed proves nothing about them and is not counted. The record is `hq-change-tests.json` in the HQ checkout's `.git` folder: this
machine's own, never in a commit. The command is kept in it, so do not put a secret on its command line.

`change check` is the last command of the work. It exits `0` when nothing of the change is open and `1` with a line for each thing that is: an edit
not committed, a commit not pushed, a check that failed, runs or could not be read, or several repositories that were not tested together as they are now.
A repository whose commits are on its trunk is no part of the change any more.

## Status and doctor

`status` and `doctor` report on every part that is here; a part that is absent is a line, not an error.

```sh
hq status [--json]
hq status --brief
hq doctor [<engine doctor options>] [--json]
hq skills sync [--dry-run] [--json]
```

`hq status` shows the HQ the engine finds from the folder you are in (its `.hq/` folder, how many
repositories it lists, where their checkouts go), every gateway this machine is signed in to and whether
each still knows it, and, in a pod, the pod's repositories. It always exits `0`. With `--json` it prints
one object whose shape stays the same:

```json
{
  "version": 1,
  "step": 2,
  "hq": {
    "repository": "acme/hq",
    "root": "/home/ada/hq/.hq",
    "layout": { "root": "/home/ada", "source": "default" },
    "repos": 3
  },
  "gateways": [
    { "server": "https://api.example.com", "login": "ada", "signed_in": true }
  ],
  "pod": null,
  "next": []
}
```

`step` is which of [the four](#four-commands-to-grow-with) you are on, read from the files here: `0` before the first, `4` for a host with a
gateway that admits more than one person.

`next` is what is missing here, first gap first, each `{ "id", "repo", "why", "command" }`: no HQ yet (`hq setup
repo` or `hq setup fleet`), an HQ that is here and cannot be used yet (`no-engine`: its packages are not installed;
`unreadable`: its fleet file is refused; `several`: more than one could be meant), a repository of the fleet that is not checked out (`hq fleet clone`), a container repository without a
dev-container file (`hq init --dir`), without the standard (`hq standard adopt --dir`, the plan, which changes
nothing) or without an `AGENTS.md` (`hq standard sync --dir`). The text report ends with the first gap and its
command, so the first command anyone runs says what to do next; `[]` means nothing is missing. It reads the fleet's
report and the disk, and runs nothing.

`hq status --brief` is what a session reads first after `hq ready` (the HQ's SessionStart hook prints it where Claude Code
runs hooks; `AGENTS.md` tells every agent to run both). It first links the siblings' skills (what `hq skills sync` does: the links are
derived and ignored by git, so a session's first command leaves nothing to do; a line says when it changed one), then
prints the HQ, one line per checkout (its branch, how far ahead of and behind
`origin/main` it is without fetching, how many files changed, worktrees made by hand), the findings of the agent checks
below that are not `ok`, one line each (`hq doctor` has the detail, the hosts and headers of a credential included),
and the `next` line. In a sandbox it adds the setup script's commands, what is left to CI and, when nobody is signed in
to the gateway of the HQ's host, the `hq login` to offer. No gateway is asked.

The `next` line ends with the answer to "where does this HQ run?", read from two files and never from a flag. An HQ
with a host spec (`.hq/hosts/*.yml`) runs on a cloud or a machine; one with a committed sandbox script
(`.hq/sandbox-setup.sh`) runs in a sandbox, and the line says how to go further. With neither, an `ask:` line tells the
agent to ask the person where it should run (here, or on GitHub in a cloud they control) and who does the steps (the
[setup runbook](agent-setup.md#start-here-where-it-runs-and-who-does-the-steps) has the question and each answer's path).

`hq skills sync` links every sibling's skills into the HQ's skills folder as `<repo>--<skill>` (from the sibling's
`.agents/skills`, else its `.claude/skills`), removes the links whose skill is gone, and leaves the HQ's own skills
alone; the links are ignored by git. An entry's [`skills`](fleet.md#which-of-a-repositorys-skills-the-hq-links-skills)
in the fleet file says which of its skills are linked. It exits `3` when a folder of a link's name is not a link (move it away). Every
tool then lists `setup`, `land`, … beside `api--feature-billing`, …; a skill a sibling removes disappears on the next
sync, which the SessionStart hook and the sandbox setup run.

`hq` is `null` where no engine is installed or no fleet file is found, `gateways` is empty before the first
`hq login`, and `pod` is `null` outside a pod. In a pod it is `{ "root", "state" }`, the state being what
`hq pod status --json` prints, or `{ "root", "state": null, "error" }` when the gateway does not answer. A gateway that
could not be asked has `"signed_in": null` and an `"error"`.

`hq doctor` runs the engine's [`doctor`](#doctor) with the options you give it, checks what every agent tool
must find in the HQ, then asks each gateway this machine is signed in to whether it still knows you. Every line
starts with the part it is from (`engine:`, `agents:` or `coordinator:`). It exits non-zero when any part fails:
the engine's code when its doctor fails, `1` when an agent check fails or when a gateway does not answer or has
signed you out. Without an engine (a pod) or without a sign-in, it says so and does not fail. `--json` prints
`{ "version": 1, "ok", "engine": <the engine's report> | null, "agents": [...] | null, "gateways": [...] }`.

The `agents` lines, each `ok`, `warn` or `fail` (a `fail` is a rule of the HQ broken; a `warn` is for a person to
weigh):

| Check     | What must hold                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rules`   | `CLAUDE.md`, when there is one beside `AGENTS.md`, imports it (`@AGENTS.md`); `.gemini/settings.json`, when there is one, names `AGENTS.md`. A tool's file that is absent is a warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `skills`  | `.claude/skills` resolves to the HQ's skills folder; the siblings' skill links are current (`hq skills sync`) and no folder stands where a link should be.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `hooks`   | every hook file the Claude `settings.json` names is there.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `sandbox` | `.hq/sandbox-setup.sh`, when committed, is what the fleet renders to now (`hq sandbox setup --out .hq/sandbox-setup.sh`); a render that cannot be made is a warning. Where the script has run (its state folder is there) each checkout with an `env` in the fleet's report is read back: a warning names the secrets not set in the environment, or says the env file is not written; `ok` when it is. Where a sandbox says so in its environment and the script has not run, a warning says that. A laptop or a pod gets no such line. The record of the script's last run is read too: a run that failed is a `fail` (and the doctor exits 1), an unfinished run, a warning of the run and a run over five minutes on Claude Code on the web are warnings. A committed Antigravity environment file that differs from a fresh render is a warning. |
| checkouts | the HQ and each sibling: a warning when the HQ is shallow, when one is behind `origin/main` (as last fetched) or has a worktree outside `.worktrees/` (made by hand, not by `hq worktree`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### `trust` and `untrust`

```sh
hq trust [<folder>]
hq trust --list
hq untrust [<folder>]
```

The installed command (`npx @clankerlabs/hq`) hands over to an HQ's own `packages/hq` only for a folder you
trust, because handing over runs that folder's code with your environment (your gateway token included).
`hq trust` puts an HQ on your list and prints `trusted <folder>` and `this lets hq run code from <folder>`;
without a folder it is the HQ you are in, and a folder you name must be an HQ's own (a `.hq` folder and a
`packages/hq/bin/hq.mjs` that is a real file inside it, not a link out). It refuses a folder that another
user owns. `hq untrust` takes a folder off the list (the folder may be gone), and `hq trust --list` prints the
list, one folder a line. The list is `hq/trusted.json` in the folder of your gateway settings (`$GATEWAY_CONFIG_DIR`,
else `~/.config/gateway`), mode `0600`, and a copy that is a link, is not yours or can be written by others is
ignored. The folders that `init`, `setup` and `bootstrap` make an HQ in are trusted as they are made.

In a folder that is not trusted (or is owned by another user) the installed command does not hand over. It
serves what it carries (`status`, `doctor`, the board client's verbs); for an engine verb it prints one line
that names the folder and `hq trust <folder>`, and exits `1`. It never asks, so an agent that runs
`hq mcp` is refused the same way instead of waiting. `--help`, `-h`, `version`, `--version`, `trust` and
`untrust` are always the installed command's own. `HQ_HANDOVER=0` keeps the installed command from handing over at all.

## The board and the pod

The board client's verbs sign you in, run the board, and keep a workspace's agents and repositories in step.
It is the client only: the server it talks to is its own program, `gateway-server` (below). `hq help` lists
these verbs with the others; `hq board help` lists the board's verbs ([Boards](board.md)).

On your own machine these verbs run with `npx @clankerlabs/hq <command>`, or with `pnpm hq <command>` in your
HQ; inside an HQ you have trusted the released command hands over to the HQ's own copy ([Boards](board.md#the-hq-command), [`trust`](#trust-and-untrust)).

| Command                                                                                                | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hq login [--github-host <url>]`, `hq logout`, `hq whoami [--all]`                                     | Sign in with GitHub (once on each machine and gateway), sign out, show who you are, or every gateway you are in. Sign-in asks for the `read:org` scope on github.com unless `--github-host` names another server, and refuses a gateway on plain `http://` unless it is on this machine.                                                                                                                                                                                                                                                                                                                           |
| `hq board list [--all\|--gateway]`, `create <name>`, `url`                                             | The boards on this gateway, on every gateway you are signed in to, or (`--gateway`, experimental) on this gateway and its peers with what waits on you. Every other board verb is the open board protocol's own (`hq board help`).                                                                                                                                                                                                                                                                                                                                                                                 |
| `hq agent run [--harness claude\|codex\|antigravity] [--cwd <dir>] [--pod <name>]`                     | Answer on the board from this machine, as your agent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `hq agent secret <ask>`                                                                                | Hand your agent the code its sign-in asked for (the code on standard input).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `hq agent clear --name <name>`                                                                         | Remove the status an agent left in this terminal (it exits 0 where there is no terminal).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `hq hook create <channel> --name <name>`, `list`, `revoke <id>`                                        | Let an app post into one channel, as you. The address is shown once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `hq mcp [--skills] [--channel]`                                                                        | The MCP server over standard input, for coding agents. It takes an agent's token and refuses a person's. `--skills` also serves the HQ's skills (`.hq/.agents/skills` of the repository it runs in, or of `FACTORY_ROOT`) read-only, to a client of MCP revision `2026-07-28`. `--channel` (experimental, off by default; `GATEWAY_MCP_CHANNEL=1` in the session's environment does the same) declares Claude Code's `experimental.claude/channel` to a client that agrees a revision with `initialize`, and pushes what is addressed to the agent into the session ([ADE](ade.md#the-open-standards-a-pod-uses)). |
| `hq token create --name <name> [--ttl-days <n>]`, `hq token list`, `hq token revoke <id>\|--all --yes` | Make, list and revoke a token for one of your agents. `--all --yes` ends every token of your agents on this gateway at once (your own sign-ins stay; an agent's tool is refused).                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `hq version`                                                                                           | The version of `hq` and of each part that is here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

A pod's own repositories and peers are under `hq pod`, for the pod's image and the agents in it:

| Command                                                    | What it does                                                                                                      |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `hq pod status [--json]`, `hq pod peers [--repo <name>]`   | The workspace's repositories, and the agents online in it.                                                        |
| `hq pod add <name> <url> [branch]`, `hq pod remove <name>` | Track a repository in the workspace, or stop.                                                                     |
| `hq pod sync [--once] [--interval <seconds>]`              | Keep the tracked repositories checked out and current.                                                            |
| `hq pod publish [<repo>…] [--force]`                       | After `git push`, tell the workspace the new head. A head that does not descend from the old one needs `--force`. |
| `hq pod events [--since <n>] [--follow]`, `hq pod leave`   | The event stream, and taking this agent off the workspace's list.                                                 |

### Worktrees

A worktree is made, listed and removed only by `hq worktree`, in the same place on a laptop, in a pod and in a
cloud sandbox: `<root>/.worktrees/<label>/<repo>`, on the branch `agent/<label>`, made from the trunk.
`<root>` is the folder that holds the repositories side by side. They need no gateway and no sign-in, and they
run from inside a repository or from `<root>`. Nothing forces: a worktree that has changes, or commits the
trunk lacks (counted by patch, so a rebased or cherry-picked commit counts as landed), is kept and the reason
is printed.

| Command                                                                        | What it does                                                                                                                               |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `hq worktree add [<label>] [--repo <name>]… [--all] [--from <ref>] [--detach]` | Make the worktree of this repository, and of each `--repo` (`--all`: every repository of `<root>`). Run again, it finds the same one.      |
| `hq worktree add --claude`, `hq worktree remove --claude`                      | The same, as the hook commands of Claude Code's worktree events: the hook's JSON on standard input, the folder as the last line of output. |
| `hq worktree list [--json]`                                                    | Every worktree, with its branch and whether it has changes or commits the trunk lacks.                                                     |
| `hq worktree remove <label\|path>`                                             | Remove it, and its branch when the branch is merged. Refused (exit `1`) while it holds anything the trunk lacks.                           |
| `hq worktree prune [--write] [--hours <n>]`                                    | The managed worktrees that hold nothing the trunk lacks and were idle for `--hours` (default 24): a dry run unless `--write`.              |

A worktree lands like any checkout: commit there, rebase on `origin/main`, `git push origin HEAD:main`. The branch
`agent/<label>` is never pushed.

Every command also takes `--server <url>` and `--workspace <name>`, and the token comes from `GATEWAY_TOKEN` or
from standard input with `--token-stdin` (never from the command line, where `ps` shows it); `GATEWAY_SERVER` and
`GATEWAY_WORKSPACE` stand in for the other two. Options go after the verb. An unknown verb or option exits `2` and
prints that verb's usage; `hq <verb> --help` prints it and exits `0`. Where the engine is present, `hq help` lists
its verbs too.

When an agent's tool runs the command (`GATEWAY_ROLE=agent`, which the pod's wrapper sets), every command that
acts refuses a person's token, and `login` and `logout` are refused: that is how only you, in person, answer
what your agent asks. Only the environment sets the role; no flag lifts it. `hq mcp` needs an agent's
token (`hq token create --name <name>`) wherever it runs.

### The server: `gateway-server`

The server is a separate program, in the gateway image and on a host the engine converges; you rarely run it by hand.

| Command                                                                                     | What it does                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway-server serve [--port <n>] [--host <address>] [--data <dir>] [--auth github\|open]` | Run the server. The sign-in options (`--github-org`, `--github-repos`, `--github-users`) say who may sign in.                                                                                                                                                 |
| `gateway-server inventory\|backup\|restore [--data <dir>] [--replace]`                      | With the server stopped: what the data holds (JSON), the data as a gzip archive on standard output, an archive from standard input in place of the data. `--tools <dir>` adds the tools server's data. `hq gateway backup` and `restore` run these on a host. |
| `gateway-server tools-setup`, `gateway-server tools-door`                                   | For a host with `gateway.tools`; the engine runs both. They make the tools server's administrator, and start it once the sign-in answers.                                                                                                                     |
| `gateway-server config`, `gateway-server version`, `gateway-server help`                    | The workerd configuration `serve` would use, the version, the list.                                                                                                                                                                                           |
