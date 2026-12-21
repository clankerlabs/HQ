name: npm

# THE COMMAND ON THE REGISTRY (docs/releasing.md, "The command on the registry"). One package of this
# repository is published, `%%publishPackage%%`, from `%%publishDir%%`. A version that is already on the
# registry is left alone, so a second run is a no-op, and `dry_run: true` packs the package and publishes
# nothing. A dispatch from the default branch only, and nothing else starts it.
#
# WHAT IS PUBLISHED IS WHAT THE REPLICATOR PUBLISHED. The package is read from the public copy, which other
# people can write to, so the run checks out `refs/tags/<tag>` (a tag, never a branch of the same name),
# checks the tag against the release shape BEFORE it checks anything out, and refuses a copy whose HEAD is not
# the commit the replicator made for this release (`commit`, passed by the workflow that dispatched this
# one). A tag or a branch someone else put there cannot be the tree that is packed and published.
#
# THE CREDENTIAL. None is kept in GitHub. The registry trusts THIS workflow file in the `npm` environment
# (trusted publishing): the engine's composite action `npm-publish` exchanges the run's own OIDC token at the
# registry for a token that can publish this one package for a few minutes, which is why the job holds
# `id-token: write`. A package created on npmjs.com with this workflow named as its trusted publisher is
# published that way from its first version, and then this job holds no state token at all. (Only the
# value `publishTokenApp` brings one in, to read a first publish's token from the store: leave it unset once
# the package exists.) The steps are the engine's composite actions, run from a checkout of the engine at ONE
# pinned commit (`standard.values.engineRef`, moved by `orchestrator fleet bump`).

on:
  workflow_dispatch:
    inputs:
%%?publishCopy%%      tag:
%%?publishCopy%%        description: "The release tag to publish (v1.2.3). The public copy must already hold it."
%%?publishCopy%%        required: true
%%?publishCopy%%        type: string
%%?publishCopy%%      commit:
%%?publishCopy%%        description: "The commit of the public copy that holds the release (the 40 characters the replicator printed): the copy's tag must be exactly this commit."
%%?publishCopy%%        required: true
%%?publishCopy%%        type: string
      dry_run:
        description: "true packs the package and shows what would be published, and publishes nothing."
        type: choice
        default: "false"
        options: ["false", "true"]
      run_key:
        description: "An opaque key the dispatching workflow passes so it can find THIS run among others: it is in the run's title. Empty by hand."
        required: false
        type: string
        default: ""

# The key is in the title, and the title is how a caller that dispatched this run finds it again.
%%?publishCopy%%run-name: npm ${{ inputs.tag }} ${{ inputs.run_key }}
%%?publishOwn%%run-name: npm ${{ inputs.run_key }}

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
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-latest
    timeout-minutes: 30
    environment: npm
    permissions:
      contents: read
      # The run's OIDC token, which the registry exchanges for a publish of this one package.
      id-token: write
    steps:
%%?publishCopy%%      # First, before anything is checked out: the tag is a release tag and the commit is a commit.
%%?publishCopy%%      - name: Check the tag and the commit are what a release names
%%?publishCopy%%        env:
%%?publishCopy%%          TAG: ${{ inputs.tag }}
%%?publishCopy%%          COMMIT: ${{ inputs.commit }}
%%?publishCopy%%        run: |
%%?publishCopy%%          set -euo pipefail
%%?publishCopy%%          shape='^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
%%?publishCopy%%          [[ "$TAG" =~ $shape ]] || { echo "::error::tag is a release tag (vX.Y.Z or vX.Y.Z-pre)"; exit 1; }
%%?publishCopy%%          [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::commit is the 40-character commit of the public copy that holds the release"; exit 1; }

      - name: Check out the caller
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          persist-credentials: false
%%?publishCopy%%
%%?publishCopy%%      # The public copy at the tag: a public repository, read with no credential of its own. The ref is the
%%?publishCopy%%      # TAG's full name: a bare name is resolved as a branch before a tag, and anyone who can write to the
%%?publishCopy%%      # copy can create a branch named like the next release.
%%?publishCopy%%      - name: Check out the public copy at the tag
%%?publishCopy%%        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
%%?publishCopy%%        with:
%%?publishCopy%%          repository: ${{ github.repository_owner }}/%%publishCopy%%
%%?publishCopy%%          ref: refs/tags/${{ inputs.tag }}
%%?publishCopy%%          path: copy
%%?publishCopy%%          persist-credentials: false
%%?publishCopy%%
%%?publishCopy%%      # The tree that is packed is the one the replicator published for this release, and no other.
%%?publishCopy%%      - name: The copy is the commit the replicator published
%%?publishCopy%%        env:
%%?publishCopy%%          COMMIT: ${{ inputs.commit }}
%%?publishCopy%%        run: |
%%?publishCopy%%          set -euo pipefail
%%?publishCopy%%          head="$(git -C copy rev-parse HEAD)"
%%?publishCopy%%          [ "$head" = "$COMMIT" ] || { echo "::error::the public copy's tag is $head, not the commit $COMMIT the replicator published: nothing is published"; exit 1; }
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
