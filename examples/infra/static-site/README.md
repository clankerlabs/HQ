# static-site

A static site on its own staging and production names. `orchestrator.config.ts` creates the
site's project and domain for each stage; the config's `static` block says how the built site is
published to them; the config's `secrets` block is the (empty) list of secrets it reads.

```sh
orchestrator infra diff --config orchestrator.config.ts --stage staging
```
