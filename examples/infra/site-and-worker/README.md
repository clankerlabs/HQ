# site-and-worker

The two together: a static site and the Worker behind it, one config, one set of stages.
The config's `static` block publishes the site; `worker/index.mjs` is the Worker;
The config's `secrets` block declares what the Worker reads.

```sh
orchestrator infra secrets check --config orchestrator.config.ts --stage staging
orchestrator infra diff --config orchestrator.config.ts --stage staging
```
