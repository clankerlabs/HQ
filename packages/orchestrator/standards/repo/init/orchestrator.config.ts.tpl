/**
 * The environments of %%name%%, declared once and run by the orchestrator:
 *
 *   orchestrator infra diff   --config orchestrator.config.ts --stage staging
 *   orchestrator infra deploy --config orchestrator.config.ts --stage staging
 *
 * A stage is an environment. `production` is protected by default: its data
 * resources are kept when the stack drops them. Add components to run(); each
 * returns names and addresses, never a secret.
 */
import { orchestrator } from "@clankerlabs/orchestrator";

export default orchestrator.app({
  name: "%%name%%",
  engine: "%%engineRange%%",
%%?account%%  state: { accountId: "%%account%%" },
  stages: { staging: {}, production: {} },
  run(ctx) {
    const host = orchestrator.hostnames("%%zone%%", ctx.stage);
    return { stage: ctx.stage, hostname: host() };
  },
});
