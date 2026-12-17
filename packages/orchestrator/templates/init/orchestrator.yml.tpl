# The host's workflow: one job that calls the engine's reusable workflow, run from the Actions tab.
# Written once by `hq init workflow`; it is yours from here. Every action: %%docsUrl%%quickstart/
# Pin one 40-character commit on the `uses:` line and in `orchestrator_ref`, and move both together.
name: Orchestrator
on:
  workflow_dispatch:
    inputs:
      action:
        type: choice
        default: provision
        options:
          [
            provision,
            select,
            sync,
            teardown,
            purge,
            fleet-sync,
            host-plan,
            host-up,
            host-converge,
            host-down,
            secrets-inbox-open,
            secrets-inbox-accept,
            secrets-rotate,
            setup-github-app,
          ]
      entry:
        description: "select: the repository (owner/name) the public name should show"
        default: ""
      user:
        description: "teardown or purge: the GitHub login of the pod to remove (an organisation admin offboarding someone); empty is your own"
        default: ""
      secret_name:
        description: "secrets-inbox-open: the names to seal, empty for every missing credential. secrets-rotate: the key to mint"
        default: ""
      sealed:
        description: "secrets-inbox-accept or setup-github-app: the sealed text the page shows. It is ciphertext, never a secret itself"
        default: ""
      app_purpose:
        description: "setup-github-app: signin for the host's own App"
        default: ""
permissions:
  contents: read
jobs:
  orchestrator:
    uses: %%engineRepository%%/.github/workflows/orchestrator-deploy.yml@%%ref%%%%releaseComment%%
    permissions:
      contents: read
      packages: read
    with:
      action: ${{ inputs.action }}
      entry: ${{ inputs.entry }}
      user: ${{ inputs.user }}
      secret_name: ${{ inputs.secret_name }}
      sealed: ${{ inputs.sealed }}
      app_purpose: ${{ inputs.app_purpose }}
      host: %%host%%
      orchestrator_ref: %%ref%%%%releaseComment%%
    secrets:
      REPLICATOR_STATE_TOKEN: ${{ secrets.REPLICATOR_STATE_TOKEN }}
