import type { RunContext } from "./app.js";
import { DEFAULT_CONVENTIONS } from "./schema/standard.js";
import { StaticSite, type StaticSiteArgs } from "./components/static-site.js";
import { transform } from "./transform.js";
import type * as pulumi from "@pulumi/pulumi";

const LABELED_TYPES = /^hcloud:index\/(server|firewall|sshKey):/;

export interface SiteConventions {
  accountId: pulumi.Input<string>;
  /** The zone every site's domains live in; each domain gets its tagged CNAME there. */
  zoneId: pulumi.Input<string>;
  /** The branch whose deploys are production. Default: the standard's (`ctx.conventions.productionBranch`). */
  productionBranch?: string;
}

/**
 * Presets: named conventions a repository calls from `run(ctx)`. They are plain
 * functions, built on `transform` (rules over every resource declared after
 * them) and on the components, so a convention an organisation sets once is the
 * same in every repository that calls it and a repository still says in its own
 * config which ones it uses. Two repositories calling one preset differ only
 * in their own names.
 */
export const presets = {
  /**
   * Labels every Hetzner resource that takes them. A label a resource sets
   * itself wins; the preset fills the rest.
   */
  labels(
    labels: Record<string, string>,
    ctx?: Pick<RunContext, "conventions">,
  ): void {
    // The standard's labels sit beneath the ones named here, which sit beneath a resource's own.
    const base = { ...(ctx?.conventions.labels ?? {}), ...labels };
    transform(LABELED_TYPES, ({ props }) => ({
      props: {
        ...props,
        labels: { ...base, ...(props.labels as object | undefined) },
      },
    }));
  },

  /**
   * Protection follows the stage: data resources (the standard's `protectedTypes`: buckets, Pages projects) are
   * protected on a protected stage and not on any other, whatever a component's
   * own default says. A repository that wants one resource protected everywhere
   * does not call this preset.
   */
  stageProtection(
    ctx: Pick<RunContext, "protect"> & Partial<Pick<RunContext, "conventions">>,
  ): void {
    for (const type of (ctx.conventions ?? DEFAULT_CONVENTIONS).protectedTypes)
      transform(type, ({ opts }) => ({
        opts: { ...opts, protect: ctx.protect },
      }));
  },

  /**
   * A static site under the organisation's conventions: the production branch,
   * the zone's tagged CNAME for each domain, and the stage's protection.
   */
  site(
    ctx: Pick<RunContext, "app" | "stage" | "protect"> &
      Partial<Pick<RunContext, "conventions">>,
    conventions: SiteConventions,
    name: string,
    args: Pick<StaticSiteArgs, "project" | "domains">,
  ): StaticSite {
    return new StaticSite(name, {
      accountId: conventions.accountId,
      productionBranch:
        conventions.productionBranch ??
        (ctx.conventions ?? DEFAULT_CONVENTIONS).productionBranch,
      project: args.project,
      domains: args.domains,
      dns: args.domains?.length
        ? { zoneId: conventions.zoneId, app: ctx.app, stage: ctx.stage }
        : undefined,
      protect: ctx.protect,
    });
  },
};
