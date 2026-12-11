name: Images

# THE HQ'S OWN IMAGES: the developer-container image `factory-base` and the
# gateway image `factory-gateway` are built here, from the engine at ONE pinned commit
# (`standard.values.engineRef`, moved by `orchestrator fleet bump`), and pushed to this repository's own
# registry namespace. They are private unless the package's own settings say otherwise. A team puts its own
# tools into the images it builds, so nothing is pulled from a registry that belongs to someone else.
# It runs on a push that changes the environment file (where the pin lives) and by hand, from the default
# branch only. An exact tag that exists is never moved; the base image's `:<major>` float only moves
# forward. The steps are the engine's composite action `build-images`; the one credential is the
# workflow's own token, with `packages: write` on this one job.

on:
  push:
    branches: [%%productionBranch%%]
    paths:
      - orchestrator.config.ts
  workflow_dispatch:
    inputs:
      push:
        description: "false builds both images and pushes nothing."
        type: choice
        default: "true"
        options: ["true", "false"]
      rebuild:
        description: "true pushes an exact tag that already exists again; false leaves it as it is."
        type: choice
        default: "false"
        options: ["false", "true"]

permissions:
  contents: read

# A push to a registry queues behind the one in flight and is never cancelled halfway.
concurrency:
  group: images-${{ github.repository }}
  cancel-in-progress: false

jobs:
  images:
    name: build the images
    if: github.ref_name == github.event.repository.default_branch
    runs-on: ubuntu-latest
    timeout-minutes: 90
%%?environment%%    environment: %%environment%%
    permissions:
      contents: read
      packages: write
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

      # Node 22 only (`install: none`): the images are built by docker, but every workflow of the family runs
      # on the one Node major the repository pins (tests/repo-standards.test.ts), and this costs seconds.
      - name: Set up Node
        uses: ./.factory/.github/actions/setup-orchestrator
        with:
          install: none

      - name: Build and push the images
        uses: ./.factory/.github/actions/build-images
        with:
          engine: .factory
          namespace: "%%imagesNamespace%%"
          push: ${{ inputs.push || 'true' }}
          rebuild: ${{ inputs.rebuild || 'false' }}
