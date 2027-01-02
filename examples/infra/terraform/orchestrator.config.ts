/**
 * The environments of acme-shop: the Terraform folder `infra/`, run once per stage by the orchestrator.
 *
 *   hq infra secrets ensure --config orchestrator.config.ts --stage staging --values-file <file>
 *   hq infra diff           --config orchestrator.config.ts --stage staging
 *   hq infra deploy         --config orchestrator.config.ts --stage staging
 *
 * Terraform keeps each stage's state in its own backend, under the stage's workspace. `production` is
 * protected by default: a deploy deletes nothing there that is not named.
 */
import { orchestrator } from "@clankerlabs/orchestrator";

export default orchestrator.app({
  name: "acme-shop",
  engine: ">=6.0.0 <7.0.0",
  // The account that holds the stored values and the published outputs: replace it with yours.
  state: { accountId: "0123456789abcdef0123456789abcdef" },
  stages: { staging: {}, production: {} },
  preview: { pattern: "pr-{number}" },
  secrets: {
    databasePassword: {
      description: "The database's first password",
      generate: "random-base64url-32",
    },
    deployRole: {
      description:
        "The cloud role a stage's run signs in as (a setting, not a credential)",
    },
  },
  plain: ["deployRole"],
  terraform: (ctx) => ({
    dir: "infra",
    workspace: ctx.stage,
    varFiles: ctx.stage === "production" ? ["production.tfvars"] : [],
    variables: { database_password: ctx.secret("databasePassword") },
    // No stored cloud key: the run proves who it is, and on your own machine your own sign-in is used.
    identity: {
      audience: "sts.amazonaws.com",
      variable: "AWS_WEB_IDENTITY_TOKEN_FILE",
    },
    env: { AWS_ROLE_ARN: ctx.secret("deployRole") },
    passEnv: ["AWS_PROFILE"],
    appEnv: { DATABASE_URL: "database_url" },
  }),
});
