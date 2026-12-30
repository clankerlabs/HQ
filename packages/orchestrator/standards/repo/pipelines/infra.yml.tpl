name: Infrastructure

# THE STAGE'S INFRASTRUCTURE, by hand (docs/environments.md): `diff` plans a stage and changes
# nothing; `remove` deletes everything a stage created, its data included, and fails if anything is
# left (a preview needs no confirmation, any other stage needs the text `remove <stage>`); `unlock` clears the stage's state lock after a
# run was killed (it needs the text `unlock <stage>`, and holds the stage's queue, so no run of
# this repository is using the lock). A release applies infrastructure through deploy.yml. A dispatch from the default branch only: this workflow RUNS orchestrator.config.ts
# with the state token, so a branch that edited that file must not be able to start it. The steps
# are the engine's composite actions, run from a checkout of the engine at ONE pinned commit
# (`standard.values.engineRef`, moved by `hq fleet bump`).

on:
  workflow_dispatch:
    inputs:
      action:
        description: "diff plans the stage and changes nothing; remove deletes everything it created, with no backup; unlock clears a stale state lock."
        type: choice
        default: diff
        options: [diff, remove, unlock]
      stage:
        description: "The stage."
        required: false
        default: "%%stage%%"
      confirm:
        description: "remove of a stage that is not a preview: the exact text `remove <stage>`; unlock: the exact text `unlock <stage>`."
        required: false
        default: ""
      delete_secrets:
        description: "remove: delete the stage's stored secrets too."
        type: boolean
        default: false

permissions:
  contents: read

concurrency:
  group: infra-${{ github.repository }}-${{ inputs.stage }}
  cancel-in-progress: false

jobs:
  infra:
    name: infra ${{ inputs.action }} ${{ inputs.stage }}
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

      - name: Validate (the inputs, the stage, the removal and unlock checks)
        uses: ./.factory/.github/actions/release-validate
        with:
          action: ${{ inputs.action }}
          stage: ${{ inputs.stage }}
          state-account: %%stateAccount%%
          confirm: ${{ inputs.confirm }}

      - name: orchestrator infra ${{ inputs.action }}
        uses: ./.factory/.github/actions/release-infra
        with:
          verb: ${{ inputs.action }}
          stage: ${{ inputs.stage }}
          state-token: ${{ secrets.%%stateSecret%% }}
          state-account: %%stateAccount%%
          confirm: ${{ inputs.confirm }}
          delete-stored-values: ${{ inputs.delete_secrets }}
