name: replicas

# THE REPLICAS (docs/replicas.md). A release of this repository is a tag `v*`. Each replica declared in
# orchestrator.config.ts (`replicas`) is one job below, named after it: the tag is exported for the
# replica's owner, held to the leak gate and to the copy's own checks, and published to the replica's
# repository as one commit and the same tag. A job whose replica already holds the tag does nothing, and a
# job refuses a target that is this repository itself or the source of this copy, so a chain of replicas
# cannot loop. By hand: dispatch with the tag, and `dry_run: true` to see the commit it would make and
# push nothing. The steps are the engine's composite action `replicator`, run from a checkout of the
# engine at ONE pinned commit (`standard.values.engineRef`, moved by `hq fleet bump`).
#
# THE CREDENTIAL. The one secret is the state token, read to open this repository's stage store. The GitHub
# App that may push to a replica is a value stored there (`hq setup app link --purpose replicator
# --repository <owner/name>`); the job mints a token from it for ONE target repository and gives it to the
# publish step alone. A dispatch input is never a credential. A tag run uses the workflow file of the
# tagged commit: keep the state token in a GitHub environment (`standard.values.environment`) that only the
# release branch and tags may use, so a tag pushed from an unreviewed commit cannot read it. Three more
# holds, whatever starts the run: the job runs only from the default branch (the REF, `refs/heads/<default>`,
# not a name a tag could also carry) or for a tag push; the action refuses a tag that is not an ancestor of the
# default branch before it reads anything; and the store is read with the default branch's environment file,
# checked out at `.default-branch`, never with the tag's own.
#
# WHAT STARTS IT. By default a push of a `v*` tag. A repository whose release workflow cuts its own tags, and
# must verify the release before anything is published, sets `standard.values.replicasOnTag: false`: the
# workflow then has no tag trigger, and that release workflow dispatches it (a dispatch made with the
# workflow's own token starts a run, where a tag pushed with it starts none) once the release is verified.

on:
%%?replicasOnTag%%  push:
%%?replicasOnTag%%    tags: ["v*"]
  workflow_dispatch:
    inputs:
      tag:
        description: "The release tag to publish (v1.2.3). It must already exist in this repository."
        required: true
        type: string
      dry_run:
        description: "true exports and checks the copy and shows the commit it would make, and pushes nothing."
        type: choice
        default: "false"
        options: ["false", "true"]
      run_key:
        description: "An opaque key the dispatching workflow passes so it can find THIS run among others: it is in the run's title. Empty by hand."
        required: false
        type: string
        default: ""
      checked_tree:
        description: "The git tree id of the copy, from a run that held it to all of its own checks: they are not repeated for that very tree. Empty: they run."
        required: false
        type: string
        default: ""

# The key is in the title, and the title is how a caller that dispatched this run finds it again.
run-name: replicas ${{ inputs.tag || github.ref_name }} ${{ inputs.run_key }}

permissions:
  contents: read

# A publish queues behind the one in flight for the same tag and is never cancelled halfway.
concurrency:
  group: replicas-${{ github.repository }}-${{ inputs.tag || github.ref_name }}
  cancel-in-progress: false

jobs:
%%replicaJobs%%
