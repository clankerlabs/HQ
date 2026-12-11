# The workspace: every unit under apps/ and packages/ is a member, installed by the
# root lockfile. A unit that must keep its own lockfile is left out here and carries
# its own pnpm-workspace.yaml.
packages:
  - "apps/*"
  - "packages/*"

# The registry occasionally drops a connection mid-install: retry with a generous
# timeout instead of failing the run.
fetchRetries: 5
fetchRetryMaxtimeout: 120000
fetchTimeout: 600000
