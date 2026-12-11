import { orchestrator } from "@clankerlabs/orchestrator";

export default orchestrator.app({
  name: "fixture-app",
  state: { accountId: "1234567890abcdef1234567890abcdef" },
  stages: { staging: {}, production: {} },
  run(ctx) {
    const site = ctx.optionalSecret("accountId");
    return { stage: ctx.stage, protect: ctx.protect, site };
  },
});
