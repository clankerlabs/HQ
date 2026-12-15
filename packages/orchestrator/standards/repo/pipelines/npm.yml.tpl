name: npm

# THE COMMAND ON THE REGISTRY (docs/releasing.md, "The command on the registry"). One package of this
# repository is published, `%%publishPackage%%`, from `%%publishDir%%`. A version that is already on the
# registry is left alone, so a second run is a no-op, and `dry_run: true` packs the package and publishes
# nothing. A dispatch from the default branch only, and nothing else starts it.
#
# THE CREDENTIAL. None is kept in GitHub. The registry trusts THIS workflow file in the `npm` environment
# (trusted publishing): the engine's composite action `npm-publish` exchanges the run's own OIDC token at the
# registry for a token that can publish this one package for a few minutes, which is why the job holds
# `id-token: write`. A package created on npmjs.com with this workflow named as its trusted publisher is
# published that way from its first version. The steps are the engine's composite actions, run from a
# checkout of the engine at ONE pinned commit (`standard.values.engineRef`, moved by
# `orchestrator fleet bump`).

on:
  workflow_dispatch:
    inputs:
%%?publishCopy%%      tag:
%%?publishCopy%%        description: "The release tag to publish (v1.2.3). The public copy must already hold it."
%%?publishCopy%%        required: true
%%?publishCopy%%        type: string
      dry_run:
        description: "true packs the package and shows what would be published, and publishes nothing."
        type: choice
        default: "false"
        options: ["false", "true"]

permissions:
  contents: read

# A publish queues behind the one in flight and is never cancelled halfway.
concurrency:
%%?publishCopy%%  group: npm-${{ github.repository }}-${{ inputs.tag }}
%%?publishOwn%%  group: npm-${{ github.repository }}
  cancel-in-progress: false

jobs:
  publish:
    name: "%%publishPackage%%"
    # The default branch's copy of this file is the one the registry trusts.
    if: github.ref_name == github.event.repository.default_branch
    runs-on: ubuntu-latest
    timeout-minutes: 30
    environment: npm
    permissions:
      contents: read
      # The run's OIDC token, which the registry exchanges for a publish of this one package.
      id-token: write
    steps:
      - name: Check out the caller
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          persist-credentials: false
%%?publishCopy%%
%%?publishCopy%%      # The public copy at the tag: a public repository, read with no credential of its own.
%%?publishCopy%%      - name: Check out the public copy at the tag
%%?publishCopy%%        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
%%?publishCopy%%        with:
%%?publishCopy%%          repository: ${{ github.repository_owner }}/%%publishCopy%%
%%?publishCopy%%          ref: ${{ inputs.tag }}
%%?publishCopy%%          path: copy
%%?publishCopy%%          persist-credentials: false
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
%%?publishOwn%%%%?publishCommands%%
%%?publishOwn%%%%?publishCommands%%      # The package as a person will get it: the workspace installed, built and tested.
%%?publishOwn%%%%?publishCommands%%      - name: Install the workspace and check the package
%%?publishOwn%%%%?publishCommands%%        uses: ./.factory/.github/actions/ci
%%?publishOwn%%%%?publishCommands%%        with:
%%?publishOwn%%%%?publishCommands%%          standard: "false"
%%?publishOwn%%%%?publishCommands%%          commands: %%publishCommands%%
%%?publishOwn%%%%?publishCommands%%          git-token: ${{ %%engineGitTokenExpr%% }}

      - name: Publish the command
        uses: ./.factory/.github/actions/npm-publish
        with:
          dir: %%publishPath%%
%%?publishCopy%%          tag: ${{ inputs.tag }}
%%?publishCopy%%          repository: ${{ github.repository_owner }}/%%publishCopy%%
          dry-run: ${{ inputs.dry_run }}
%%?publishTokenApp%%          token-app: %%publishTokenApp%%
%%?publishTokenApp%%          token-stage: %%publishTokenStage%%
%%?publishTokenApp%%          state-token: ${{ secrets.%%stateSecret%% }}
%%?publishTokenApp%%          state-account: %%stateAccount%%
