name: Images

# THE HQ'S OWN IMAGES: the developer-container image `factory-base` and the
# gateway image `factory-gateway` are built here, from the engine at ONE pinned commit
# (`standard.values.engineRef`, moved by `hq fleet bump`), and pushed to this repository's own
# registry namespace. They are private unless the package's own settings say otherwise. A team puts its own
# tools into the images it builds, so nothing is pulled from a registry that belongs to someone else.
# Two repositories of one owner that both build images each need a namespace of their own: the repository
# variable `IMAGES_NAMESPACE` (`ghcr.io/acme/team`) names it without a change to a file.
# It runs on a push that changes the environment file (where the pin lives) and by hand, from the default
# branch only. An exact tag that exists is never moved; the base image's `:<major>` float only moves
# forward.
#
# MULTI-ARCH AND SIGNED. Each platform builds natively on a runner of its own architecture (`amd64` on
# `ubuntu-24.04`, `arm64` on `ubuntu-24.04-arm`) with the engine's composite action `build-images`, and
# pushes by digest, with provenance and a bill of materials. `publish` then joins them under the exact
# tag as ONE multi-arch OCI image (`publish-images`) and signs it keyless with cosign: the signature's
# identity is THIS workflow file in this repository, which is what a host checks before it runs an
# image (`image.signedBy` of the host spec). The one credential is the workflow's own token
# (`packages: write` on the three jobs) and the run's OIDC token (`id-token: write` on `publish` only).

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
  amd64:
    name: build the images (linux/amd64)
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-24.04
    timeout-minutes: 90
%%?environment%%    environment: %%environment%%
    permissions:
      contents: read
      packages: write
    outputs:
      base-image: ${{ steps.build.outputs.base-image }}
      gateway-image: ${{ steps.build.outputs.gateway-image }}
      tag: ${{ steps.build.outputs.tag }}
      base-digest: ${{ steps.build.outputs.base-digest }}
      gateway-digest: ${{ steps.build.outputs.gateway-digest }}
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

      - name: Build and push the images (linux/amd64, by digest)
        id: build
        uses: ./.factory/.github/actions/build-images
        with:
          engine: .factory
          namespace: ${{ vars.IMAGES_NAMESPACE || '%%imagesNamespace%%' }}
          platform: linux/amd64
          push: ${{ inputs.push || 'true' }}
          rebuild: ${{ inputs.rebuild || 'false' }}

  arm64:
    name: build the images (linux/arm64)
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-24.04-arm
    timeout-minutes: 90
%%?environment%%    environment: %%environment%%
    permissions:
      contents: read
      packages: write
    outputs:
      base-image: ${{ steps.build.outputs.base-image }}
      gateway-image: ${{ steps.build.outputs.gateway-image }}
      tag: ${{ steps.build.outputs.tag }}
      base-digest: ${{ steps.build.outputs.base-digest }}
      gateway-digest: ${{ steps.build.outputs.gateway-digest }}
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

      - name: Build and push the images (linux/arm64, by digest)
        id: build
        uses: ./.factory/.github/actions/build-images
        with:
          engine: .factory
          namespace: ${{ vars.IMAGES_NAMESPACE || '%%imagesNamespace%%' }}
          platform: linux/arm64
          push: ${{ inputs.push || 'true' }}
          rebuild: ${{ inputs.rebuild || 'false' }}

  publish:
    name: publish the multi-arch images, signed
    needs: [amd64, arm64]
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && (inputs.push || 'true') == 'true'
    runs-on: ubuntu-24.04
    timeout-minutes: 20
%%?environment%%    environment: %%environment%%
    permissions:
      contents: read
      packages: write
      # The signature's identity: cosign signs with this run's OIDC token, keyless.
      id-token: write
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

      - name: Join the platforms under the tag, sign, move the float
        uses: ./.factory/.github/actions/publish-images
        with:
          base-image: ${{ needs.amd64.outputs.base-image }}
          gateway-image: ${{ needs.amd64.outputs.gateway-image }}
          tag: ${{ needs.amd64.outputs.tag }}
          base-digests: ${{ needs.amd64.outputs.base-digest }} ${{ needs.arm64.outputs.base-digest }}
          gateway-digests: ${{ needs.amd64.outputs.gateway-digest }} ${{ needs.arm64.outputs.gateway-digest }}
