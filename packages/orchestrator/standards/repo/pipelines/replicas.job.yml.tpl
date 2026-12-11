  %%replicaName%%:
    name: %%replicaName%%
    if: github.event_name == 'push' || github.ref_name == github.event.repository.default_branch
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
          stage: %%stage%%
          state-token: ${{ secrets.%%stateSecret%% }}
          state-account: %%stateAccount%%
          engine: .factory
