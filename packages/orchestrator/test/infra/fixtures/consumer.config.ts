import { orchestrator } from "@clankerlabs/orchestrator";

// A second repository's config: it reads the first one's published URL.
export default orchestrator.app({
  name: "consumer-app",
  state: { accountId: "1234567890abcdef1234567890abcdef" },
  stages: { staging: {}, production: {} },
  dependsOn: [
    { app: "fixture-app", stage: "staging", key: "siteUrl" },
    { app: "fixture-app", stage: "staging", key: "siteId" },
  ],
  run(ctx) {
    return {
      upstream: ctx.output("fixture-app", "staging", "siteUrl"),
    };
  },
});
