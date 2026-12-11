# worker

An edge Worker with a text variable, a secret and a domain on each stage. `worker/index.mjs` is
uploaded as it is. The `secrets` block of the config declares the two secrets it reads: `sessionKey` is
generated on the runner, `zoneId` comes from a private values file.

```sh
orchestrator infra secrets ensure --config orchestrator.config.ts --stage staging --values-file <file>
orchestrator infra diff --config orchestrator.config.ts --stage staging
```
