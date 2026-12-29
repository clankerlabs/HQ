  %%replicaName%%:
    name: %%replicaName%%
    if: github.event_name == 'push' || github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-latest
    timeout-minutes: 90
%%?environment%%    environment: %%environment%%
    permissions:
      contents: read
    steps:
      # The tag the run is about, with every tag and the history: the release notes list the commits
      # since the previous release.
      - name: Check out the release tag
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          ref: ${{ inputs.tag && format('refs/tags/{0}', inputs.tag) || github.ref }}
          fetch-depth: 0
          persist-credentials: false

      # The repository's environment file as the DEFAULT BRANCH holds it. The action loads it with the state
      # token in the environment to read the stored App, so it is never the tag's own file (a tag is a commit
      # nobody reviewed); the action refuses a `config` that the tag tracks.
      - name: Check out the default branch's environment file
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          repository: ${{ github.repository }}
          ref: ${{ github.event.repository.default_branch }}
          path: .default-branch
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

      - name: Publish the replica
        id: replica
        uses: ./.factory/.github/actions/replicator
        with:
          name: %%replicaName%%
          repository: %%replicaRepository%%
          manifest: %%replicaManifest%%
          mode: %%replicaMode%%
%%?replicaOwnerName%%          owner-name: %%replicaOwnerName%%
          values: %%replicaValues%%
          tag: ${{ inputs.tag || github.ref_name }}
          dry-run: ${{ inputs.dry_run || 'false' }}
          checked-tree: ${{ inputs.checked_tree }}
          stage: %%stage%%
          config: .default-branch/orchestrator.config.ts
          state-token: ${{ secrets.%%stateSecret%% }}
          state-account: %%stateAccount%%
          engine: .factory

      # What the run did, for the workflow that dispatched it (it reads this artifact by the run's key): the
      # status, and the commit of the replica that holds the release.
      - name: Record what was published
        env:
          NAME: %%replicaName%%
          REPOSITORY: ${{ steps.replica.outputs.repository }}
          TAG: ${{ steps.replica.outputs.tag }}
          STATUS: ${{ steps.replica.outputs.status }}
          COMMIT: ${{ steps.replica.outputs.commit }}
        run: |
          set -euo pipefail
          mkdir -p "$RUNNER_TEMP/replica-result"
          jq -n --arg name "$NAME" --arg repository "$REPOSITORY" --arg tag "$TAG" --arg status "$STATUS" --arg commit "$COMMIT" \
            '{name: $name, repository: $repository, tag: $tag, status: $status, commit: $commit}' > "$RUNNER_TEMP/replica-result/result.json"

      - name: Keep the result
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: replica-result-%%replicaName%%
          path: ${{ runner.temp }}/replica-result/result.json
          if-no-files-found: error
          retention-days: 7
