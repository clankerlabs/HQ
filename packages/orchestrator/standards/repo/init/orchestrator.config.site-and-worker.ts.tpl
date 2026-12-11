/**
 * The environments of %%name%%: a static site and the edge Worker behind it,
 * declared once and run by the orchestrator.
 *
 *   orchestrator infra secrets ensure --config orchestrator.config.ts --stage staging --values-file <file>
 *   orchestrator infra diff           --config orchestrator.config.ts --stage staging
 *   orchestrator infra deploy         --config orchestrator.config.ts --stage staging
 *
 * A stage is an environment. `production` is protected by default. The site's
 * CONTENT is published by the `static` block below (`run` only creates the
 * project and its domain); the secrets this file reads are declared in
 * `secrets` below; the Worker's code is worker/index.mjs.
 */
import { orchestrator } from "@clankerlabs/orchestrator";

// The account that holds the site, the Worker and the state: replace it with yours.
const ACCOUNT_ID = "%%accountOrPlaceholder%%";

// One Pages project per stage; `static` below uploads to the same ones.
const PROJECTS: Record<string, string> = {
  production: "%%name%%",
  staging: "%%name%%-staging",
};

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
  // How the built site is uploaded to the projects `run` declares below.
  static: {
    adapter: "vite",
    buildCommands: ["pnpm run build"],
    apiBoundary: "%%apiBoundary%%",
    environments: {
      production: { baseUrl: "https://%%zone%%" },
      staging: { baseUrl: "https://staging.%%zone%%" },
    },
    targets: [
      {
        key: "site",
        outputDirectory: "dist",
        artifactName: "site-dist",
        smokeCommand:
          'curl --fail --silent --show-error "$STATIC_DEPLOY_URL" > /dev/null',
        environments: {
          production: {
            project: PROJECTS.production!,
            productionBranch: "main",
          },
          staging: { project: PROJECTS.staging!, productionBranch: "main" },
        },
      },
    ],
  },
  run(ctx) {
    const host = orchestrator.hostnames("%%zone%%", ctx.stage);
    const site = new orchestrator.StaticSite("site", {
      accountId: ACCOUNT_ID,
      project: PROJECTS[ctx.stage]!,
      productionBranch: "main",
      domains: [host()],
      protect: ctx.protect,
    });
    const api = new orchestrator.Worker("api", {
      accountId: ACCOUNT_ID,
      scriptName:
        ctx.stage === "production"
          ? "%%name%%-api"
          : `%%name%%-api-${ctx.stage}`,
      module: "worker/index.mjs",
      compatibilityDate: "2025-01-01",
      bindings: {
        vars: { APP_ENV: ctx.stage },
        secrets: { SESSION_KEY: ctx.secret("sessionKey") },
      },
      domains: [{ zoneId: ctx.secret("zoneId"), hostname: host("api") }],
    });
    return {
      stage: ctx.stage,
      url: site.url,
      hostname: host(),
      api: api.scriptName,
      apiHostname: host("api"),
    };
  },
});
