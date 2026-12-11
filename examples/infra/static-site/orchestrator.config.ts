/**
 * The environments of acme-site, declared once and run by the orchestrator:
 *
 *   orchestrator infra diff   --config orchestrator.config.ts --stage staging
 *   orchestrator infra deploy --config orchestrator.config.ts --stage staging
 *
 * A stage is an environment. `production` is protected by default: its data
 * resources are kept when the stack drops them. The site's CONTENT is published
 * by the `static` block below; `run` only creates the project and its domain.
 */
import { orchestrator } from "@clankerlabs/orchestrator";

// The account that holds the site and the state: replace it with yours.
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

// One Pages project per stage; `static` below uploads to the same ones.
const PROJECTS: Record<string, string> = {
  production: "acme-site",
  staging: "acme-site-staging",
};

export default orchestrator.app({
  name: "acme-site",
  engine: ">=2.1.0 <3.0.0",
  state: { accountId: ACCOUNT_ID },
  stages: { staging: {}, production: {} },
  // This site reads no stored value; list each one here when it does.
  secrets: {},
  // How the built site is uploaded to the projects `run` declares below.
  static: {
    adapter: "vite",
    buildCommands: ["pnpm run build"],
    apiBoundary: "None: a browser-only static artifact. No API is deployed.",
    environments: {
      production: { baseUrl: "https://acme.example" },
      staging: { baseUrl: "https://staging.acme.example" },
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
    const host = orchestrator.hostnames("acme.example", ctx.stage);
    const site = new orchestrator.StaticSite("site", {
      accountId: ACCOUNT_ID,
      project: PROJECTS[ctx.stage]!,
      productionBranch: "main",
      domains: [host()],
      protect: ctx.protect,
    });
    return { stage: ctx.stage, url: site.url, hostname: host() };
  },
});
