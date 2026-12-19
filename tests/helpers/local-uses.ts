/**
 * Every local `uses:` the workflows and composite actions under `.github` may name: a directory of a
 * checkout the job already trusts, so there is no second pointer to pin (tests/sha-pinned-uses.test.ts).
 */
export const LOCAL_USES: readonly string[] = [
  // the pipeline's steps, run from the engine checkout the workflows make at `.factory/`
  // (the rendered pipelines, orchestrator-release.yml, orchestrator-deploy.yml), and by one another
  // (`ci` is the public copy's: its rendered ci.yml runs it, this repository's own ci.yml is its own;
  // `replicator` is run by the rendered `replicas.yml`, in a repository that declares replicas)
  "./.factory/.github/actions/build-images",
  "./.factory/.github/actions/ci",
  "./.factory/.github/actions/drift",
  "./.factory/.github/actions/npm-publish",
  "./.factory/.github/actions/previews",
  "./.factory/.github/actions/publish-images",
  "./.factory/.github/actions/release-infra",
  "./.factory/.github/actions/release-static",
  "./.factory/.github/actions/release-validate",
  "./.factory/.github/actions/replicator",
  "./.factory/.github/actions/run-command",
  "./.factory/.github/actions/setup-orchestrator",
  "./.factory/.github/actions/static-site",
  // the caller's own managed action, run only with github_app_from: it mints the
  // read token the engine checkout then uses (the engine is private).
  "./.github/actions/checkout-toolkit",
  "./.github/actions/setup-orchestrator",
  // a caller's own deploy workflow runs the CI of the commit it is about to publish.
  "./.github/workflows/ci.yml",
  "./.github/workflows/orchestrator-deploy.yml",
  "./.github/workflows/orchestrator-release.yml",
];
