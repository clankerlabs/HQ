/**
 * This repository's own environment file: it declares the layout standard the repository follows and
 * no stage with resources. `orchestrator standard check --strict` holds the tree to it, and the
 * repository's `ci.yml` is rendered from the standard's template, so a change to the pipeline is a
 * change of a value here, then `orchestrator standard sync --write` (docs/standard.md).
 *
 * This repository IS the engine, so its pipelines run the engine from the commit they run on
 * (`engineSelf`) and there is no older pin to keep. A repository of your own pins a release instead:
 * `engineRef`, moved by `orchestrator fleet bump`.
 *
 * A stage of your own goes in `stages` and `run` (docs/environments.md): they describe what a
 * repository deploys, and this one deploys nothing. To publish the landing page (apps/hqrepo) or the web
 * app (apps/client), add the `state`, `static` and `StaticSite` blocks of docs/static-sites.md and turn on
 * `standard.values.deploy`.
 */
import { orchestrator } from "@clankerlabs/orchestrator";

export default orchestrator.app({
  name: "hq",
  standard: {
    profile: "hq-repo",
    values: {
      engineSelf: true,
      // The images a host runs, built by this repository's own `Images` workflow from the commit it is on and
      // pushed to its own registry (docs/quickstart.md, "Build your images first"). Nobody publishes them.
      images: true,
      // What the rendered CI runs for the root workspace; `pnpm run verify` also covers the gateway,
      // the app and the coordinator, each with its own install.
      ciCommands:
        "check:lockfile,lint,knip,check:format,typecheck,schema:check,test",
    },
    exempt: [],
  },
  stages: { production: {} },
  run(ctx) {
    return { stage: ctx.stage };
  },
});
