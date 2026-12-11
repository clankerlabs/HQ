# The credentials this repository's tooling reads from the environment, for varlock
# (https://github.com/dmno-dev/varlock). NAMES only: every value lives in the orchestrator's store
# or the shell that runs a verb, never in a file of this tree. `pnpm run scan:secrets` fails when
# a value that is set in the shell appears in a tracked file.
#
# @defaultSensitive=true @defaultRequired=false
# ---

# The Cloudflare token of the account that holds the orchestrator's state bucket.
REPLICATOR_STATE_TOKEN=
