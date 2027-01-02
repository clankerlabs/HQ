# CI speed

What the budget is and how it is measured. The measuring tool is
`hq ci audit` ([the CLI page](cli.md#ci-audit)): it reads a repository's
completed runs and splits every job into **waiting** (queued for a runner),
**setup** (set up, checkout, setup-\*, cache, install, containers) and **running**
(the checks), at p50 and p95, plus the slowest steps. The biggest bucket is the
one to fix first. `packages/orchestrator/test/ci-audit.test.ts` pins the split against a real run. The tool is part of the engine, so
every repository runs the same copy and keeps no script of its own.

No workflow runs the audit. Run it by hand, with a token that may read the repository's Actions runs
in `GITHUB_TOKEN` (export it in your own shell; it is read and never printed). It writes nothing.

```sh
hq ci audit --repo <owner/name> --workflow ci.yml --runs 150
```

## Three rules that outrank speed

1. The full suite runs before anything reaches `main` (it is the deploy gate).
2. A failure is never hidden: no retry that turns red into green, no skipped test.
3. Nothing is checked less: a faster tool replaces a slower one only where it
   catches the same defects, shown on seeded violations.

## What runs, and when

Agents push often and in small steps, so the rule is that a check runs when something it reads changed, and once.
This is how the engine's own repository does it:

- **Nothing runs on a push.** Its deploy runs every two hours, once for all the pushes of that time, and ends in
  its first job when there is nothing to release.
- **A job runs when a file it reads changed**, or its own text in `ci.yml`. One script holds the list of files for
  every job, with a test, and runs the job whenever it cannot tell.
- **What passed is not paid for again.** After a red run each job is compared with the last commit it passed on,
  not with the last release, so a fix runs the red job and the jobs the fix touches.
- **What passed before the push is not run again**, once a host runs the [check cache](check-cache.md): the pipeline
  skips the suites of the root and of the gateway when they passed on the same files.
- **The small smokes come first.** The large jobs start when they have passed.
- **To run everything**, dispatch `ci.yml` on `main`. On a branch it runs what the branch changes.

## Measured 2026-12-28

Every run of 25 to 28 December, each job rounded up to a minute as GitHub bills it: 2,610 minutes, 1,658 of them
`Deploy` and 535 `Release`.

- **Red runs**: a fix ran every job of the red run again. On 28 December a smoke of one minute failed in a run of
  108 minutes whose other jobs had all passed.
- **A release ran the copy's own checks twice** (about 17 minutes each) while a third job waited for the second.
- **The base image was built from its Features up each time** (10 to 14 minutes), because the engine's own files came
  before the Features in the Dockerfile.
- **A test of `host down` waited 7 minutes** for an address that answers nothing. `ssh` now gives up on a connection
  after 20 seconds, so the command itself is that much quicker on a host that is gone.

## Measured 2026-12-09

Read from the completed runs of a fleet's repositories (job and step times, in seconds).

- **A push ran the CI twice** where the repository renders `deploy.yml`: `ci.yml` had its own `push` trigger and
  `deploy.yml` called it for the same commit (on a static site, 41 to 47 of 160 job-seconds, about a quarter, were
  the second run). The standard's `ci.yml` now has a `push` trigger only when the repository has no release workflow
  (`ciPushTrigger`, `standard-rendered.test.ts`).
- **A large application's validation was one serial job**: 629 s, of which the unit tests were 338 s. They now run as two
  parallel shards beside it (`unit-tests`), and the required checks finish in about 5 minutes instead of 10.5. The
  `validate / ` prefix still covers every job, so a reused verdict (`prior`) cannot hide a failed shard.
- **The disk clean-up before the image build** took 95 s, deleting five trees one after another; the deletions now start
  together.
- **Left, with the number that decides it:** `publish-static-site` waits for the whole CI (then installs and builds the
  Expo export again, 57 + 67 s) although only its publish step needs the verdict; building in parallel with the CI and
  gating only the publish would take about 3 minutes off the deploy. `build-dev-image` (459 s) already runs beside the
  deploy. The staging apply (`Provision the stage` 110 s, `Build and push Docker image` 99 s) is the next biggest
  bucket after that.

## A host on the runner

The engine's CI has one job that is a live run rather than a check of files: a `docker` host on the hosted
runner, with no vendor credential. It builds the base image on the runner (`host images`),
runs `host up` with an ephemeral state, provisions one container of a public repository, reads `host diagnostics` and removes all
of it. It runs only when the engine, the images or the job change (its path gate), beside the other jobs rather
than before them, and it writes each verb's seconds to the job summary, so a slower verb shows in the run that made
it slower.

## Measure before you change

Run the audit first: the p50 / p95 table over the last 150 runs is what the command above prints. Paste it here
when you measure, and fix the biggest bucket first.
