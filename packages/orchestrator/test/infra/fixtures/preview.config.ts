import { orchestrator } from "@clankerlabs/orchestrator";

export default orchestrator.app({
  name: "fixture-app",
  state: { accountId: "1234567890abcdef1234567890abcdef" },
  stages: { staging: {}, production: {} },
  preview: { pattern: "pr-{number}", ttl: "7d" },
  run(ctx) {
    return { stage: ctx.stage, preview: ctx.preview };
  },
});
