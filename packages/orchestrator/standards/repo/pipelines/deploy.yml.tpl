name: Deploy

# THE STANDARD RELEASE (docs/release-pipeline.md). A run on `%%productionBranch%%` is a release of
# the stage `%%stage%%` of orchestrator.config.ts: its infrastructure is applied (under the policy:
# nothing deleted or replaced unless named), then the sites are built, sealed, published and
# smoked. A dispatch on another branch is a preview: the same build and publish under the
# branch's alias, no infrastructure. Nothing is published until ci.yml has passed for the same
# commit. The steps are the engine's composite actions, run from a checkout of the engine at ONE
# pinned commit (`standard.values.engineRef`, moved by `hq fleet bump`).
%%?deployCron%%#
%%?deployCron%%# WHEN: on the timer of `standard.values.deployCron`, not on every push, so the pushes between two runs
%%?deployCron%%# share one release. The `due` job ends a run whose commit a timed run already took, whether it passed
%%?deployCron%%# or failed: push a fix, or start the workflow by hand for a retry or for what cannot wait.

on:
%%?deployOnPush%%  push:
%%?deployOnPush%%    branches: [%%productionBranch%%]
%%?deployCron%%  schedule:
%%?deployCron%%    - cron: "%%deployCron%%"
  workflow_dispatch:
    inputs:
      stage:
        description: "The stage to release or preview."
        required: false
        default: "%%stage%%"
      imports:
        description: "First run only: name=id,name=id for the live resources to adopt."
        required: false
        default: ""
      allow_destroy:
        description: "Resources this release may delete or replace, comma-separated."
        required: false
        default: ""
      plan_digest:
        description: "Apply only the plan with this digest, as infra.yml's diff printed it."
        required: false
        default: ""

permissions:
  contents: read

concurrency:
  group: deploy-${{ github.ref }}
  cancel-in-progress: false

jobs:
%%?deployCron%%  due:
%%?deployCron%%    name: Due (is there a commit to release)
%%?deployCron%%    # One core at a third of the price: this job makes one API call.
%%?deployCron%%    runs-on: ubuntu-slim
%%?deployCron%%    timeout-minutes: 5
%%?deployCron%%    permissions:
%%?deployCron%%      # This workflow's own earlier runs.
%%?deployCron%%      actions: read
%%?deployCron%%    outputs:
%%?deployCron%%      due: ${{ steps.due.outputs.due }}
%%?deployCron%%    steps:
%%?deployCron%%      - name: Look for an earlier timed run of this commit
%%?deployCron%%        id: due
%%?deployCron%%        env:
%%?deployCron%%          GH_TOKEN: ${{ github.token }}
%%?deployCron%%        run: |
%%?deployCron%%          set -euo pipefail
%%?deployCron%%          if [ "$GITHUB_EVENT_NAME" != schedule ]; then
%%?deployCron%%            echo "due=true" >> "$GITHUB_OUTPUT"
%%?deployCron%%            exit 0
%%?deployCron%%          fi
%%?deployCron%%          if [ "$GITHUB_REF" != "refs/heads/%%productionBranch%%" ]; then
%%?deployCron%%            echo "::error::GitHub runs a timer on the default branch only, and that is $GITHUB_REF_NAME, not %%productionBranch%%: make %%productionBranch%% the default branch, or empty standard.values.deployCron"
%%?deployCron%%            exit 1
%%?deployCron%%          fi
%%?deployCron%%          # A cancelled run took nothing. What cannot be read releases: a release of the same commit changes nothing.
%%?deployCron%%          taken="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/deploy.yml/runs?event=schedule&status=completed&head_sha=$GITHUB_SHA&per_page=100" \
%%?deployCron%%            --jq '[.workflow_runs[] | select(.conclusion != "cancelled")] | length')" || taken=0
%%?deployCron%%          if [ "$taken" = 0 ]; then due=true; else due=false; fi
%%?deployCron%%          echo "due=$due" >> "$GITHUB_OUTPUT"
%%?deployCron%%          echo "Earlier timed runs of $GITHUB_SHA: $taken. Release: $due." >> "$GITHUB_STEP_SUMMARY"
%%?deployCron%%
  ci:
    name: CI
%%?deployCron%%    needs: due
%%?deployCron%%    if: needs.due.outputs.due == 'true'
    uses: ./.github/workflows/ci.yml
    permissions:
      contents: read
    secrets:
      %%stateSecret%%: ${{ secrets.%%stateSecret%% }}
      FACTORY_GITHUB_TOKEN: ${{ secrets.FACTORY_GITHUB_TOKEN }}

  release:
    name: release (${{ inputs.stage || '%%stage%%' }})
    needs: ci
    if: needs.ci.result == 'success'
    runs-on: ubuntu-latest
    timeout-minutes: 60
%%?environment%%    environment: %%environment%%
    permissions:
      contents: read
%%?stageIdentity%%      id-token: write
    env:
      ACTION: ${{ github.ref == 'refs/heads/%%productionBranch%%' && 'release' || 'preview' }}
      STAGE: ${{ inputs.stage || '%%stage%%' }}
    steps:
      - name: Refuse a pull request
        if: github.event_name == 'pull_request' || github.event_name == 'pull_request_target'
        run: |
          echo "::error::this workflow holds credentials and is not run for a pull request: ci.yml checks those"
          exit 1

      - name: Check out the caller
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          persist-credentials: false
%%?hostApp%%
%%?hostApp%%      - name: Mint the engine's read token (token only)
%%?hostApp%%        id: engine_app
%%?hostApp%%        uses: ./.github/actions/checkout-toolkit
%%?hostApp%%        with:
%%?hostApp%%          ref: %%engineCheckoutRef%%
%%?hostApp%%          engine-repository: %%engineCheckoutRepo%%
%%?hostApp%%          state-token: ${{ secrets.%%stateSecret%% }}
%%?hostApp%%          state-account: %%hostAccount%%
%%?hostApp%%          host-app: %%hostApp%%
%%?hostApp%%          host-stage: %%hostStage%%
%%?hostApp%%          checkout: "false"

      - name: Check out the engine at the pinned commit
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          repository: %%engineCheckoutRepo%%
          ref: %%engineCheckoutRef%%
          path: .factory
          token: ${{ %%engineTokenExpr%% }}
          persist-credentials: false

      - name: Set up orchestrator (node, the engine)
        uses: ./.factory/.github/actions/setup-orchestrator
        with:
          install: engine

      - name: Validate the release (the inputs, the stage, the preview and removal checks)
        id: validate
        uses: ./.factory/.github/actions/release-validate
        with:
          action: ${{ env.ACTION }}
          stage: ${{ env.STAGE }}
          state-account: %%stateAccount%%
          imports: ${{ inputs.imports }}
          allow-destroy: ${{ inputs.allow_destroy }}
          static-branch: ${{ github.ref_name }}

      - name: Decide the static step (and validate its contract)
        id: static
        uses: ./.factory/.github/actions/release-static
        with:
          phase: prepare
          action: ${{ env.ACTION }}
          stage: ${{ env.STAGE }}
          kind: ${{ steps.validate.outputs.kind }}
          static-branch: ${{ github.ref_name }}

      - name: orchestrator infra deploy
        if: env.ACTION == 'release'
        uses: ./.factory/.github/actions/release-infra
        with:
          verb: deploy
          stage: ${{ env.STAGE }}
          state-token: ${{ secrets.%%stateSecret%% }}
          state-account: %%stateAccount%%
          allow-destroy: ${{ inputs.allow_destroy }}
          imports: ${{ inputs.imports }}
          approve: ${{ inputs.plan_digest }}
          write-outputs: "true"

      - name: Name the static canonical URL (a preview's alias on the stage's project)
        if: steps.static.outputs.run == 'true' && steps.static.outputs.environment == 'preview'
        uses: ./.factory/.github/actions/release-static
        with:
          phase: alias
          stage: ${{ env.STAGE }}
          contract: ${{ steps.static.outputs.contract }}
          outputs: ${{ env.ORCHESTRATOR_OUTPUTS_FILE }}

%%?buildCommand%%      - name: Build
%%?buildCommand%%        uses: ./.factory/.github/actions/run-command
%%?buildCommand%%        with:
%%?buildCommand%%          command: %%buildCommand%%
%%?buildCommand%%          stage: ${{ env.STAGE }}
%%?buildCommand%%          static-contract: ${{ steps.static.outputs.contract }}
%%?buildCommand%%%%?hostApp%%          git-token: ${{ steps.engine_app.outputs.token }}

      - name: Publish the static sites (seal, credentials, publish, receipt)
        id: publish
        if: steps.static.outputs.run == 'true'
        uses: ./.factory/.github/actions/release-static
        with:
          phase: publish
          stage: ${{ env.STAGE }}
          contract: ${{ steps.static.outputs.contract }}
          outputs: ${{ env.ORCHESTRATOR_OUTPUTS_FILE }}
          state-token: ${{ secrets.%%stateSecret%% }}

%%?workersCommand%%      - name: Workers
%%?workersCommand%%        if: env.ACTION == 'release'
%%?workersCommand%%        uses: ./.factory/.github/actions/run-command
%%?workersCommand%%        with:
%%?workersCommand%%          command: %%workersCommand%%
%%?workersCommand%%          stage: ${{ env.STAGE }}
%%?workersCommand%%          state-token: ${{ secrets.%%stateSecret%% }}
%%?workersCommand%%          state-account: %%stateAccount%%

%%?runtimeCommand%%      - name: Runtime
%%?runtimeCommand%%        if: env.ACTION == 'release'
%%?runtimeCommand%%        uses: ./.factory/.github/actions/run-command
%%?runtimeCommand%%        with:
%%?runtimeCommand%%          command: %%runtimeCommand%%
%%?runtimeCommand%%          stage: ${{ env.STAGE }}
%%?runtimeCommand%%          state-token: ${{ secrets.%%stateSecret%% }}
%%?runtimeCommand%%          state-account: %%stateAccount%%

%%?smokeCommand%%      - name: Smoke
%%?smokeCommand%%        uses: ./.factory/.github/actions/run-command
%%?smokeCommand%%        with:
%%?smokeCommand%%          command: %%smokeCommand%%
%%?smokeCommand%%          stage: ${{ env.STAGE }}
%%?smokeCommand%%          static-site-url: ${{ steps.publish.outputs.site_url }}
%%?smokeCommand%%          static-app-url: ${{ steps.publish.outputs.app_url }}

      - name: Forget the stage's outputs
        if: always()
        run: rm -f "${ORCHESTRATOR_OUTPUTS_FILE:-/nonexistent}"
