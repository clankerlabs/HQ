name: Drift

# THE SCHEDULED DRIFT CHECK (docs/environments.md, "Drift on a schedule"): each stage named below is
# refreshed from the cloud and compared with orchestrator.config.ts, on the cron and by hand. NOTHING
# is applied; the run is red when a stage drifted or a check could not run, and it opens no issue.
# A dispatch from the default branch only: this workflow RUNS orchestrator.config.ts with the state
# token, so a branch that edited that file must not be able to start it. The steps are the
# engine's composite action `drift`, run from a checkout of the engine at ONE pinned commit
# (`standard.values.engineRef`, moved by `hq fleet bump`).

on:
%%?driftCron%%  schedule:
%%?driftCron%%    - cron: "%%driftCron%%"
  workflow_dispatch:
    inputs:
      stages:
        description: "The stages to check, comma-separated."
        required: false
        default: "%%driftStages%%"

permissions:
  contents: read

# A refresh writes the cloud's truth into the stage's state: runs queue and are never cancelled.
concurrency:
  group: drift-${{ github.repository }}
  cancel-in-progress: false

jobs:
  drift:
    name: drift ${{ inputs.stages || '%%driftStages%%' }}
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-latest
    timeout-minutes: 60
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

      - name: orchestrator infra drift
        uses: ./.factory/.github/actions/drift
        with:
          stages: ${{ inputs.stages || '%%driftStages%%' }}
          state-token: ${{ secrets.%%stateSecret%% }}
          state-account: %%stateAccount%%
