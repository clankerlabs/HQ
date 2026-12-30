import { orchestrator } from "@clankerlabs/orchestrator";

export default orchestrator.app({
  name: "acme",
  stages: { staging: {}, production: {} },
  preview: { pattern: "pr-{number}" },
  secrets: { databasePassword: {} },
  terraform: (ctx) => ({
    dir: "infra",
    workspace: ctx.stage,
    backendConfig: ["path=state/default", "workspace_dir=state"],
    varFiles: ctx.stage === "production" ? ["production.tfvars"] : [],
    variables: {
      password: ctx.secret("databasePassword"),
      ...(process.env.TEST_VARIABLES
        ? (JSON.parse(process.env.TEST_VARIABLES) as Record<string, string>)
        : {}),
    },
    env: { PROVIDER_TOKEN: ctx.secret("databasePassword") },
    passEnv: ["AWS_PROFILE"],
    identity: { audience: "sts.example", variable: "PROVIDER_TOKEN_FILE" },
    appEnv: { DATABASE_URL: "database_url" },
    replaceable: process.env.TEST_REPLACEABLE
      ? [process.env.TEST_REPLACEABLE]
      : [],
  }),
});
