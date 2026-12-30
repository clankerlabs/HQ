---
title: The release pipeline
description: One rendered workflow releases a repository the same way every time, and a dispatch gives a branch its own preview.
---

# The release pipeline

**The release is a file of your own repository.** A repository that follows the standard renders its
`ci.yml`, `deploy.yml` and `infra.yml` from the standard's templates with its own `standard.values`
([The pipeline](standard.md#the-pipeline)): turn it on with `deploy: true`, give the commands that build and check
it, and run `hq standard sync --write`. Those files check out the engine at one pinned commit and run the
engine's actions below from it, so nothing is called across repositories and the engine's repository needs no
Actions access setting for yours. Change a default with a value, a layered set or `standard.own`
([Change a default](standard.md#change-a-default)); `hq standard check` fails a rendered file edited by hand,
and the `workflow-*` rules hold every workflow of the repository to pinned `uses`, read-only permissions, no
untrusted input in a script and a non-cancelling concurrency group on the ones that apply infrastructure.

Every repository releases in the same order: check the files, bring the environment up to
date, build, publish the static sites, deploy the workers and the runtime, check that it
works. That order is the rendered `deploy.yml`. Your repository keeps only what is yours: the stage a push
releases and the commands that build and check it.

```ts
// orchestrator.config.ts
standard: {
  profile: "repo",
  values: {
    engineRef: "<40-character commit>",
    deploy: true,
    stage: "production",
    stateAccount: "0123456789abcdef0123456789abcdef",
    buildCommand: "pnpm install --frozen-lockfile && pnpm run build",
    workersCommand: "./scripts/deploy-workers.sh",
    smokeCommand: "./scripts/smoke.sh",
  },
},
```

A push to the production branch (or [a timer](#release-on-a-timer)) is a release of `stage`, once `ci.yml` has passed
for the same commit. The one secret is `REPLICATOR_STATE_TOKEN`. The engine is read with the workflow's own token, so the repository that holds it has
to be readable by yours (or `FACTORY_GITHUB_TOKEN`, or a stored GitHub App through `hostApp`).

## Where the steps live

The steps are composite actions of the engine, in `.github/actions/`, and the rendered workflows run them from the
engine checkout they make at `.factory/` (at `engineRef`). No workflow of another repository is called.

| Action             | Holds                                                                                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release-validate` | The input checks, the stage's kind (a listed stage or a preview, protected or not), the Terraform a stage's own folder pins, the preview's stage check and the removal's typed confirmation. |
| `release-static`   | The static step in three phases: `prepare` (the contract, the decision, its validation), `alias` (a preview's canonical URL), `publish` (seal, credentials, publish, receipt).               |
| `release-infra`    | One `hq infra diff\|deploy\|remove\|unlock` for the stage: `deploy.yml` deploys, `infra.yml` diffs, removes and unlocks.                                                                     |
| `run-command`      | One of your commands (build, workers, runtime, smoke) with `bash -euo pipefail -c` and the environment above.                                                                                |
| `ci`               | The standard CI, run by a repository's rendered `ci.yml`: the standard check, the cached install, the package scripts.                                                                       |
| `drift`            | The scheduled drift check of the stages, run by `drift.yml` ([Drift on a schedule](environments.md#drift-on-a-schedule)).                                                                    |
| `previews`         | The preview expiry, run by `previews.yml` ([Preview expiry](environments.md#preview-expiry)).                                                                                                |

What an action cannot hold stays in the workflow: the `secrets`, the `permissions`, the concurrency
group and the job itself, and the bootstrap that must run before the engine is on disk (the refusal
of a pull request, the checks of the engine's repository and commit, the two checkouts, the engine's
read token). Every secret is an INPUT of an action (`state-token`); an action reads no `secrets`
context and sets no permission, and each `run:` declares `shell: bash`. The state token is the `env:`
of exactly one step of each action that takes it: the infra verb, the credentials check and the
publish step, and the credentialed command (the workers and runtime).

## The steps

| Step     | What it does                                                                                                                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| validate | Reads `orchestrator.config.ts` and says what the stage is (a listed stage or a preview, protected or not), and checks the shape of the static file.                                                                                                    |
| infra    | Deploys the stage with `hq infra deploy` (only the diff with `action: diff`), and writes the stage's outputs to a private file.                                                                                                                        |
| build    | Runs your `buildCommand`. The state credential is not in its environment; `STATIC_SITE_CONTRACT` names the static contract file when the config publishes a site.                                                                                      |
| static   | When the config has a `static` block: builds the toolkit's contract from it, seals the build, loads the credential, publishes ([Static sites](static-sites.md)). A target's own smoke command gets the same `STATIC_SITE_CONTRACT`, and no credential. |
| workers  | Runs your `workersCommand`.                                                                                                                                                                                                                            |
| runtime  | Runs your `runtimeCommand`.                                                                                                                                                                                                                            |
| smoke    | Runs your `smokeCommand`.                                                                                                                                                                                                                              |

Each row is one action or one phase of one (see above). A command left empty is skipped. A failing step stops the release, and nothing after it
runs. Your commands run with `bash -euo pipefail` and see `ORCHESTRATOR_STAGE`,
`ORCHESTRATOR_OUTPUTS_FILE` (the stage's addresses and names, never a secret) and
`FACTORY_BIN` (the engine, so a command can read a stored value with
`hq infra secrets get`). The workers and runtime commands also receive
`REPLICATOR_STATE_TOKEN`; the build and the smoke do not.

The commands are reviewed code in your workflow file. Never build one from a dispatch input or
from pull-request text.

### Values and inputs

The values of the standard that shape a release ([The pipeline](standard.md#the-pipeline)): `deployCron`, `stage`, `stateAccount`,
`buildCommand`, `workersCommand`, `runtimeCommand` and `smokeCommand`. A dispatch of `deploy.yml` takes three inputs, all
strings:

| Input           | Meaning                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `stage`         | The stage to release or preview: `staging`, `production`, or a preview's name such as `pr-12`. Default: the `stage` value. |
| `imports`       | First run only: `name=id` pairs for the live resources to adopt (see [Environments](environments.md)).                     |
| `allow_destroy` | Resources this release may delete or replace, comma-separated; anything else the diff would delete stops the release.      |

The environment file is `orchestrator.config.ts`; its `static` block, when it has one, says what is published
([Static sites](static-sites.md)). A private engine is read with `FACTORY_GITHUB_TOKEN`, or with a token minted from a
GitHub App kept in a host store (`hostApp`, `hostStage`, `hostAccount`), with the repository's managed
checkout action; the build can fetch a git dependency of the engine with it.

By default a release of `production` uses the static file's `production` environment, a preview
uses `preview`, and any other stage uses the environment of its own name. The Pages branch is
`main`, or the stage's name for a preview.

## Release on a timer

Every push to the production branch is a release, and each one runs the whole CI. Where agents push many small
commits, let the pushes of two hours share one release:

```ts
// orchestrator.config.ts, in standard.values
deployCron: "23 */2 * * *", // UTC
```

Then run `hq standard sync --write` and push the changed `deploy.yml`. From then on:

- A push starts no release. The timer releases the newest commit, once its CI has passed.
- A timed run whose commit an earlier timed run already took ends after one short job, whether that run passed
  or failed. A failed commit is not tried again by itself: push a fix, or start the workflow by hand.
- What cannot wait, you start by hand: `gh workflow run deploy.yml`.
- GitHub runs a timer on the default branch only, so the production branch must be the default branch. The run
  fails and says so when it is not.

A wrong commit is found up to two hours later than with a release on every push, and one release then holds
several commits. Leave `deployCron` empty, the default, to release on every push.

## A branch preview

A dispatch of `deploy.yml` on a branch other than the production branch is a preview: no infrastructure, your
`buildCommand`, the static sites published under the branch's alias, your `smokeCommand`. Use it to look at a branch
before it is merged. It runs on a listed stage (the one whose config owns the Pages projects), named by the `stage`
input. It starts only from a `workflow_dispatch`, because it holds the state credential, and it refuses `imports` and
`allow_destroy`. A config with no `static` block has nothing to preview, which is an error. The smoke command also sees
`STATIC_SITE_URL` and `STATIC_APP_URL`, the addresses the publish step reached.

## Protected stages and removing one

A release of a protected stage is the same release: the diff must pass the policy, so nothing
is deleted that you did not name in `allow_destroy`. Putting a person in front of it is your
workflow's choice (a branch rule, or a manual trigger).

Taking a stage down is the `remove` action of `infra.yml` ([Running it from a
workflow](environments.md#running-it-from-a-workflow)). A [preview stage](environments.md#previews) is removed
with no confirmation, because it holds nothing that outlives it. Any other stage needs the typed text
`remove <stage>`. The run stops before it starts if it is missing.

A preview whose pull request closed without anyone removing it is removed once it is older than its `ttl` by the
scheduled [preview expiry](environments.md#preview-expiry) (`previews: true`); a scheduled [drift
check](environments.md#drift-on-a-schedule) of each stage is `drift: true`. Both are rendered workflows of your own
repository and use the one secret, `REPLICATOR_STATE_TOKEN`.

## Hosts and pods

Releasing a repository is the rendered files above and nothing else. Running a **host** and the **pods** on it
(`host-up`, `provision`, `fleet-sync` and the rest of the [quickstart](quickstart.md#3-the-workflow--one-job-that-calls-the-reusable-workflow))
is a different job with a different owner: the repository that holds the HQ, which need not follow the standard. That
control plane stays one reusable workflow, `orchestrator-deploy.yml`, called from one job of the host owner's own
workflow at a pinned commit. It is not a way to release a repository, and a repository's `ci.yml`, `deploy.yml`,
`infra.yml`, `drift.yml` and `previews.yml` never call it.

The same file also carries four actions for a host owner who wants the environments of the HQ's own
`orchestrator.config.ts` run from that one caller: `infra-diff`, `infra-deploy`, `infra-remove` and `infra-unlock`. They
run the same `hq infra` verbs as the rendered `infra.yml`, for one `stage`, with the inputs `config`, `stage`,
`allow_destroy`, `confirm` and `state_account`, and they share a host's checkout and state credential but none of its
host or pod steps. A repository that follows the standard does not need them: its `infra.yml` is the one way to run its
environments.

## Runs queue, never cancel

Releases and manual environment runs of one repository and stage share one queue
(`infra:<repository>:<stage>`): they run one at a time and are never cancelled half way.

## Pull requests

A pull request's run is not a place for the state token. The release reads the account's stored secrets with the
state token and runs the repository's own config and commands, so whoever runs their code there is running it with
every stored secret. The rendered workflows that hold the token have no `pull_request` trigger, `deploy.yml`
refuses that event before it checks anything out, and `release-validate` refuses it again. The one rendered
workflow that does run for a pull request, `ci.yml`, reads the token in no step that runs for one: with a
`hostApp`, the step that mints the engine's read token is skipped for a pull request, and the engine is read with
`FACTORY_GITHUB_TOKEN` or the workflow's own token there. The `workflow-trigger` rule of `standard check` fails any
workflow that reads the token in a step a pull request runs. A preview is made by a manual trigger
(`workflow_dispatch`) started by a person who may write to the repository; it expires with its `ttl` if nobody
removes it. A pull request is checked with no credential by the repository's own rendered `ci.yml`
([the pipeline](standard.md#the-pipeline)).

**What a repository secret does not stop.** GitHub runs the workflow files of the branch or pull request that
started a run, and gives a pull request from the same repository, and a dispatch on any branch, the repository's
secrets. Whoever may push a branch can change a workflow file there, so a state token kept as a repository secret
is readable by everyone with write access. A pull request from a fork gets no secret. To close this, keep the
token as the secret of a GitHub environment, limit that environment to the production branch, and set
`standard.values.environment` to its name: the jobs that hold the token (`deploy.yml`'s release, `infra.yml`,
`drift.yml`, `previews.yml`) then run in that environment, and a run from any other branch is refused the secret.
`ci.yml` runs outside it, so with an environment a private engine is read in CI with `FACTORY_GITHUB_TOKEN`. A
branch preview needs its branch allowed in the environment as well.

The state token reaches only the steps that need it: the infrastructure step, the static
publish step and your workers and runtime commands. It is never written to the job's
environment, so the build, the smoke and every action that runs after a step do not hold it.

That holds for the steps' environments, not for the job's disk or processes. The build is your own command and runs
in the same job as the steps that follow it, from the same workspace: a build that changes a file under `.factory/`,
writes to the job's `GITHUB_ENV` or `GITHUB_PATH`, or leaves a process running can change what a later step does with
the token. The build command is reviewed code on the production branch, and the `environment` above is what keeps
any other branch from running it with the token. A release job that builds in one job and publishes in another is
not built (see [Known limits](known-limits.md)).
