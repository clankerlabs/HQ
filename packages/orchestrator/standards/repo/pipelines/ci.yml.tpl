name: CI

# THE STANDARD CI (docs/standard.md). It checks the tree against the repository standard this
# repository declares, installs the workspace and runs its scripts, in ONE job named `CI passed`:
# the single status a branch rule or a deploy waits for. The steps are the engine's composite
# action `ci`, run from a checkout of the engine at ONE pinned commit (`standard.values.engineRef`,
# moved by `orchestrator fleet bump`); nothing is called across repositories.
#
# On a push to the production branch this workflow runs by itself only where the repository has no release
# workflow; with one (`deploy`), deploy.yml calls it for the same commit, so it is never run twice.
#
# A pull request holds no state token: the token that opens every stored secret is never an input
# of a step that runs for one (`workflow-trigger` checks it), so the engine is read with
# FACTORY_GITHUB_TOKEN (or the workflow's own token) there.

on:
%%?ciPushTrigger%%  push:
%%?ciPushTrigger%%    branches: [%%productionBranch%%]
  pull_request:
  workflow_dispatch:
  workflow_call:
    secrets:
      %%stateSecret%%:
        required: false
      FACTORY_GITHUB_TOKEN:
        required: false

permissions:
  contents: read

concurrency:
  group: ci-${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  ci:
    name: CI passed
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - name: Check out the caller
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          persist-credentials: false
%%?ciHostApp%%
%%?ciHostApp%%      - name: Mint the engine's read token (token only)
%%?ciHostApp%%        id: engine_app
%%?ciHostApp%%        if: github.event_name != 'pull_request'
%%?ciHostApp%%        uses: ./.github/actions/checkout-toolkit
%%?ciHostApp%%        with:
%%?ciHostApp%%          ref: %%engineCheckoutRef%%
%%?ciHostApp%%          engine-repository: %%engineCheckoutRepo%%
%%?ciHostApp%%          state-token: ${{ secrets.%%stateSecret%% }}
%%?ciHostApp%%          state-account: %%hostAccount%%
%%?ciHostApp%%          host-app: %%hostApp%%
%%?ciHostApp%%          host-stage: %%hostStage%%
%%?ciHostApp%%          checkout: "false"

      - name: Check out the engine at the pinned commit
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          repository: %%engineCheckoutRepo%%
          ref: %%engineCheckoutRef%%
          path: .factory
          token: ${{ %%ciEngineTokenExpr%% }}
          persist-credentials: false

      - name: Set up orchestrator (node, the engine)
        uses: ./.factory/.github/actions/setup-orchestrator
        with:
          install: engine

      - name: CI (the standard check, the install and the scripts)
        uses: ./.factory/.github/actions/ci
        with:
          commands: %%ciCommands%%
          git-token: ${{ %%ciGitTokenExpr%% }}
