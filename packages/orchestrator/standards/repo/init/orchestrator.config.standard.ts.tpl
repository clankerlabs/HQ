/**
 * The environments of %%name%%, declared once and run by the orchestrator:
 *
 *   orchestrator infra diff   --config orchestrator.config.ts --stage staging
 *   orchestrator infra deploy --config orchestrator.config.ts --stage staging
 *
 * `standard` is the layout this repository follows (`orchestrator standard check`):
 * programs under apps/, libraries under packages/. A path that is deliberately
 * different goes in `exempt`, each with the reason.
 */
import { orchestrator } from "@clankerlabs/orchestrator";

export default orchestrator.app({
  name: "%%name%%",
  engine: "%%engineRange%%",
%%?account%%  state: { accountId: "%%account%%" },
  standard: {
    profile: "%%standardProfile%%",
    values: {
      engineRef: "%%engineRef%%", // %%release%%
    },
    exempt: [],
  },
  stages: { staging: {}, production: {} },
  run(ctx) {
    const host = orchestrator.hostnames("%%zone%%", ctx.stage);
    return { stage: ctx.stage, hostname: host() };
  },
});
