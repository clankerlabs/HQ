name: Check out the engine
description: >
  Checks the engine repository out at ONE pinned 40-character commit into a folder of the
  workspace (`.factory/` by default), so the engine, its composite actions
  (`./.factory/.github/actions/setup-orchestrator`, `./.factory/.github/actions/static-site`)
  and the toolkit (`.factory/packages/orchestrator/src/deploy`) are reached through that pinned
  checkout and never through a copy kept in this repository. The engine repository is
  private: a one-hour read-only installation token is minted from the GitHub App whose id
  and key live in a host's store, read with only the state token (REPLICATOR_STATE_TOKEN,
  the repository's one secret). A job that holds no secrets cannot use this action.

  This file is MANAGED by the repository standard (`orchestrator standard check` reports a
  copy that differs, `standard sync --write` refreshes it): every repository holds the
  same bytes, and everything that differs between repositories is an input the calling
  workflow passes. To move the engine: change the `ref` the workflows pass (`orchestrator
  fleet bump` does it), never this file.

  The token is scoped to the engine repository alone (`owner` and `repositories` come from
  `engine-repository`), so a run that leaks it exposes that one repository and not the others
  the App is installed on.

  The same token lets `pnpm install` fetch a git dependency pinned to the engine
  repository (`git+https://…#<sha>&path:packages/<pkg>`). pnpm records such a dependency
  under its ssh form, so the install step rewrites BOTH ssh forms to https with the token,
  for that step alone (nothing is written to disk). With this action as step `engine` and
  `checkout: "false"` (the token alone, when nothing else needs the checkout), the install
  step's `env` is: GIT_CONFIG_COUNT "2"; GIT_CONFIG_KEY_0 and GIT_CONFIG_KEY_1 both
  `url.https://x-access-token:TOKEN@github.com/.insteadOf`, where TOKEN is the expression
  reading this action's `token` output (the runner evaluates an expression written in this
  text, so none is spelled here); GIT_CONFIG_VALUE_0 `git@github.com:`; GIT_CONFIG_VALUE_1
  `ssh://git@github.com/`.

inputs:
  ref:
    description: The 40-character commit of the engine repository to check out
    required: true
  engine-repository:
    description: The engine repository, `owner/name`
    required: true
  state-token:
    description: The repository secret REPLICATOR_STATE_TOKEN
    required: true
  state-account:
    description: The account that holds the state bucket (an identifier, not a secret)
    required: true
  host-app:
    description: The app of the host whose store holds the GitHub App (`<name>-host`)
    required: true
  host-stage:
    description: The stage of that host (for example `production`)
    required: true
  app-id-name:
    description: The stored name of the GitHub App's id
    required: false
    default: gatewayAppId
  app-key-name:
    description: The stored name of the GitHub App's private key
    required: false
    default: gatewayAppPrivateKey
  path:
    description: Where the checkout goes, relative to the workspace
    required: false
    default: .factory
  install:
    description: What setup-orchestrator installs from the checkout (`engine`, `full` or `none`)
    required: false
    default: engine
  checkout:
    description: >
      Check the engine out (`true`), or mint the token alone (`false`): an install step that
      only needs the token for the package's git dependency skips the checkout.
    required: false
    default: "true"

outputs:
  token:
    description: The read-only installation token (one hour), for an install step that fetches a git dependency of the engine repository
    value: ${{ steps.token.outputs.token }}
  path:
    description: The checkout's folder
    value: ${{ inputs.path }}

runs:
  using: composite
  steps:
    - name: Read the GitHub App from the host store
      id: creds
      shell: bash
      env:
        REPLICATOR_STATE_TOKEN: ${{ inputs.state-token }}
        ORCHESTRATOR_STATE_ACCOUNT: ${{ inputs.state-account }}
        HOST_APP: ${{ inputs.host-app }}
        HOST_STAGE: ${{ inputs.host-stage }}
        APP_ID_NAME: ${{ inputs.app-id-name }}
        APP_KEY_NAME: ${{ inputs.app-key-name }}
        REF: ${{ inputs.ref }}
        REPOSITORY: ${{ inputs.engine-repository }}
      run: |
        set -euo pipefail
        if ! printf '%s' "$REF" | grep -Eq '^[0-9a-f]{40}$'; then
          echo "::error::ref must be a full 40-character commit"; exit 1
        fi
        if ! printf '%s' "$REPOSITORY" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'; then
          echo "::error::engine-repository must be owner/name"; exit 1
        fi
        if [ -z "${REPLICATOR_STATE_TOKEN:-}" ]; then
          echo "::error::state-token (the repository secret REPLICATOR_STATE_TOKEN) is required"; exit 1
        fi
        if ! printf '%s' "$ORCHESTRATOR_STATE_ACCOUNT" | grep -Eq '^[0-9a-f]{32}$'; then
          echo "::error::state-account must be the 32-character account id"; exit 1
        fi
        echo "::add-mask::$REPLICATOR_STATE_TOKEN"
        dir="$(mktemp -d "$RUNNER_TEMP/app.XXXXXX")"
        node "$GITHUB_WORKSPACE/.github/scripts/read-orchestrator-secret.mjs" "$HOST_APP" "$HOST_STAGE" "$APP_ID_NAME,$APP_KEY_NAME" --out "$dir"
        app_id="$(cat "$dir/$APP_ID_NAME")"
        pem="$(cat "$dir/$APP_KEY_NAME")"
        rm -rf "$dir"
        case "$pem" in
          *$'\n'*) ;;
          *) pem="$(printf '%s' "$pem" | sed 's/\\n/\n/g')" ;;
        esac
        echo "::add-mask::$app_id"
        # The token is for the engine repository alone, never the whole owner.
        echo "engine-owner=${REPOSITORY%%/*}" >> "$GITHUB_OUTPUT"
        echo "engine-name=${REPOSITORY#*/}" >> "$GITHUB_OUTPUT"
        while IFS= read -r line; do
          [ -n "$line" ] && echo "::add-mask::$line"
        done <<<"$pem"
        delim="EOF_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
        {
          echo "app-id=$app_id"
          echo "private-key<<$delim"
          printf '%s\n' "$pem"
          echo "$delim"
        } >> "$GITHUB_OUTPUT"
        echo "read the App from the host store -- masked"

    - name: Mint the read-only installation token
      id: token
      uses: actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1 # v3.2.0
      with:
        app-id: ${{ steps.creds.outputs.app-id }}
        private-key: ${{ steps.creds.outputs.private-key }}
        owner: ${{ steps.creds.outputs.engine-owner }}
        repositories: ${{ steps.creds.outputs.engine-name }}
        permission-contents: read

    - name: Check out the engine
      if: ${{ inputs.checkout == 'true' }}
      uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      with:
        repository: ${{ inputs.engine-repository }}
        ref: ${{ inputs.ref }}
        path: ${{ inputs.path }}
        token: ${{ steps.token.outputs.token }}
        persist-credentials: false

    - name: Set up the engine from the checkout
      if: ${{ inputs.checkout == 'true' && inputs.install != 'none' }}
      shell: bash
      env:
        CHECKOUT: ${{ inputs.path }}
      run: |
        set -euo pipefail
        # The composite cannot `uses:` a path that is an input, so the setup action is
        # reached by the caller: `uses: ./<path>/.github/actions/setup-orchestrator`. This
        # step only asserts the checkout is one.
        test -f "$GITHUB_WORKSPACE/$CHECKOUT/packages/orchestrator/bin/orchestrator.js" || {
          echo "::error::$CHECKOUT is not an engine checkout"; exit 1; }
        echo "engine checked out at $CHECKOUT; next: uses: ./$CHECKOUT/.github/actions/setup-orchestrator"
