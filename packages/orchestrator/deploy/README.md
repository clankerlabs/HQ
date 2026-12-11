# orchestrator toolkit 3.0.0

The static-site toolkit (`@clankerlabs/deployer`): a dependency-free
Node 22 package and the composite action `.github/actions/static-site` that
ship an already-built static site to its hosting projects. Adopter page:
`docs/static-sites.md`.

It does five things and creates nothing: no project, no domain, no DNS record,
no infrastructure. A declared project that does not exist stops the release.

## Operations

`node cli.mjs <operation> <contract.json> [--outputs <file>]`

- `validate`: check the contract, the environment variables of this run and the
  release context, before any credential is read.
- `seal`: after your own build and checks pass, write a digest of every file
  into the artifact, bound to the commit, the environment, the canonical URL and
  the exact contract.
- `credentials`: take the hosting token from the job's environment
  (`REPLICATOR_STATE_TOKEN`), mask it and export it for the publisher. Never in
  a job output; never in a pull request.
- `defaults`: print `STATIC_SITE_BASE_URL=<url>` for the run's environment and
  branch (a preview's address is derived from its project).
- `publish`: check every target and every seal, then upload the sealed files
  without rebuilding, run each target's smoke command, and write
  `static-site-receipt.json` (project ids, immutable URLs, previous deployments).

## The contract

The contract is built from the `static` block of the repository's `orchestrator.config.ts` by
`orchestrator infra static-contract` (see `examples/` for the shape). A target's `project` is a name or `{ "fromOutput": "<key>" }`, read
at publish time from the stage's outputs file (`--outputs`), so a rename needs no
contract edit. `validate` and `seal` check the shape only.

A run reads absolute origins from `STATIC_SITE_BASE_URL` (plus
`STATIC_SITE_ORIGIN` / `STATIC_SITE_APP_ORIGIN` when the contract requires
them), `STATIC_SITE_ENV` and `STATIC_SITE_BRANCH`. Options earlier versions accepted and nothing used (the 1.x fallback variables, the
bare-hostname and URL-prefix forms, a target's `id` and `owner`) are refused, saying so.

`smokeCommand` is reviewed repository code, run with `STATIC_DEPLOY_URL` and
`STATIC_DEPLOY_TARGET`. Never fill it from a dispatch input or pull-request text.

## Using it

The action puts the package's path in `STATIC_DEPLOY_TOOLKIT` (the name is the
public contract for a repository's own shell adapter: `node
"$STATIC_DEPLOY_TOOLKIT/cli.mjs" ...`). Reach the action through a checkout of
this repository at a pinned 40-character commit (a second checkout beside the
caller's, e.g. at `.factory/`, then `uses: ./.factory/.github/actions/static-site`),
or render the release (`deploy: true`, docs/release-pipeline.md). Nothing is copied into the
adopting repository.

## Rollback

There is no automatic rollback after a partial multi-project upload. Read the
receipt and redeploy the previous commit, or restore the recorded previous
deployments through the path that owns the resource. Keep the previous pin,
contract and workflow together as one unit.

Library exports: `environment` (`readEnvironment`, `normalizeOrigin`,
`assertReleaseContext`), `pages` (`assertPagesTarget`, `publishArtifact`),
`credentials` (`loadOrchestratorCredentials`), `artifact` (`artifactIdentity`,
`assertArtifactIdentity`). Tests: `cd orchestrator && node --test`.
