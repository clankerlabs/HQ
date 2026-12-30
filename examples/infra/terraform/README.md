# terraform

An app whose environments are its own Terraform folder, `infra/`, with one workspace per stage. The `terraform`
function of `orchestrator.config.ts` says how a stage runs it: its variables, how it signs in to the cloud, and
which output becomes `DATABASE_URL`. Nothing in the folder is written for HQ.

```sh
hq infra secrets ensure --config orchestrator.config.ts --stage staging --values-file <file>
hq infra diff --config orchestrator.config.ts --stage staging
```
