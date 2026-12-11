/**
 * The environments of %%name%%: an edge Worker, declared once and run by the orchestrator.
 *
 *   orchestrator infra secrets ensure --config orchestrator.config.ts --stage staging --values-file <file>
 *   orchestrator infra diff           --config orchestrator.config.ts --stage staging
 *   orchestrator infra deploy         --config orchestrator.config.ts --stage staging
 *
 * A stage is an environment. `production` is protected by default. The secrets
 * this file reads are declared in `secrets` below; the Worker's code is
 * worker/index.mjs, uploaded as it is.
 */
import { orchestrator } from "@clankerlabs/orchestrator";

// The account that holds the Worker and the state: replace it with yours.
const ACCOUNT_ID = "%%accountOrPlaceholder%%";

export default orchestrator.app({
  name: "%%name%%",
  engine: "%%engineRange%%",
  state: { accountId: ACCOUNT_ID },
%%?standardProfile%%  standard: {
%%?standardProfile%%    profile: "%%standardProfile%%",
%%?standardProfile%%    values: {
%%?standardProfile%%      engineRef: "%%engineRef%%", // %%release%%
%%?standardProfile%%    },
%%?standardProfile%%    exempt: [%%standardExempt%%],
%%?standardProfile%%  },
  stages: { staging: {}, production: {} },
  // The stored values this file reads: required ones are checked before anything is planned.
  secrets: {
    sessionKey: {
      description:
        "Signs the Worker's sessions; generated on the runner, never printed",
      generate: "random-hex-32",
    },
    zoneId: {
      description:
        "The id of the DNS zone the Worker's name lives in (a setting, not a credential): give it in a values file",
    },
  },
  // Stored settings, not credentials: an address built from one may be an output.
  plain: ["zoneId"],
  run(ctx) {
    const host = orchestrator.hostnames("%%zone%%", ctx.stage);
    const api = new orchestrator.Worker("api", {
      accountId: ACCOUNT_ID,
      scriptName:
        ctx.stage === "production" ? "%%name%%" : `%%name%%-${ctx.stage}`,
      module: "worker/index.mjs",
      compatibilityDate: "2025-01-01",
      bindings: {
        vars: { APP_ENV: ctx.stage },
        secrets: { SESSION_KEY: ctx.secret("sessionKey") },
      },
      domains: [{ zoneId: ctx.secret("zoneId"), hostname: host("api") }],
    });
    return { stage: ctx.stage, api: api.scriptName, hostname: host("api") };
  },
});
