import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { DnsRecord } from "./dns-record.js";
import { withPriorType } from "./prior-type.js";

export interface StaticSiteArgs {
  accountId: pulumi.Input<string>;
  /** The Pages project's name. */
  project: string;
  /** The branch whose deploys are production. */
  productionBranch: string;
  /** Custom domains to attach (`example.com`). */
  domains?: string[];
  /** When set, each domain also gets a tagged CNAME to `<project>.pages.dev`. */
  dns?: { zoneId: pulumi.Input<string>; app: string; stage: string };
  /** Keep the project when the stack drops it. Default: the stage's protection. */
  protect?: boolean;
}

/**
 * A static site: a Pages project, its custom domains and (optionally) their
 * CNAMEs. The project is PROTECTED and kept on delete by default, and the
 * settings a person edits in the dashboard (build config, deployment
 * configs, source) are not this component's to overwrite: only the name and
 * the production branch are.
 */
export class StaticSite extends pulumi.ComponentResource {
  readonly project: cloudflare.PagesProject;
  readonly url: pulumi.Output<string>;

  constructor(
    name: string,
    args: StaticSiteArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super(
      "orchestrator:index:StaticSite",
      name,
      {},
      withPriorType("StaticSite", opts),
    );
    const protect = args.protect ?? true;
    this.project = new cloudflare.PagesProject(
      `${name}-project`,
      {
        accountId: args.accountId,
        name: args.project,
        productionBranch: args.productionBranch,
      },
      {
        parent: this,
        protect,
        retainOnDelete: true,
        ignoreChanges: ["buildConfig", "deploymentConfigs", "source"],
      },
    );
    this.url = pulumi.interpolate`https://${args.project}.pages.dev`;
    for (const domain of args.domains ?? []) {
      const key = domain.replace(/[^a-z0-9]+/g, "-");
      const attached = new cloudflare.PagesDomain(
        `${name}-domain-${key}`,
        {
          accountId: args.accountId,
          projectName: this.project.name,
          name: domain,
        },
        { parent: this, protect, retainOnDelete: true },
      );
      if (args.dns)
        new DnsRecord(
          `${name}-dns-${key}`,
          {
            zoneId: args.dns.zoneId,
            name: domain,
            type: "CNAME",
            content: pulumi.interpolate`${args.project}.pages.dev`,
            app: args.dns.app,
            stage: args.dns.stage,
          },
          { parent: this, dependsOn: [attached] },
        );
    }
    this.registerOutputs({ url: this.url });
  }
}
