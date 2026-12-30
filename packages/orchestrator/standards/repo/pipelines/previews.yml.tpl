name: Previews

# PREVIEW EXPIRY (docs/environments.md, "Preview expiry"): the preview stages in the state bucket are
# listed with their age against the `ttl` orchestrator.config.ts declares, by hand and on the cron
# when `previewsCron` is set. Removing the expired ones is a choice (the `previewsRemove` value, or
# the dispatch input): until then a run only lists. A stage the preview pattern does not make is
# never touched. A dispatch from the default branch only: this workflow RUNS orchestrator.config.ts
# with the state token. The steps are the engine's composite action `previews`, run from a checkout
# of the engine at ONE pinned commit (`standard.values.engineRef`, moved by `hq fleet bump`).

on:
%%?previewsCron%%  schedule:
%%?previewsCron%%    - cron: "%%previewsCron%%"
  workflow_dispatch:
    inputs:
      remove:
        description: "true removes the expired previews; false only lists them."
        type: choice
        default: "%%previewsRemove%%"
        options: ["false", "true"]

permissions:
  contents: read

concurrency:
  group: previews-${{ github.repository }}
  cancel-in-progress: false

jobs:
  previews:
    name: expire previews
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-latest
    timeout-minutes: 30
%%?environment%%    environment: %%environment%%
    permissions:
      contents: read
%%?stageIdentity%%      id-token: write
    steps:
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

      - name: orchestrator infra previews
        uses: ./.factory/.github/actions/previews
        with:
          remove: ${{ inputs.remove || '%%previewsRemove%%' }}
          state-token: ${{ secrets.%%stateSecret%% }}
          state-account: %%stateAccount%%
