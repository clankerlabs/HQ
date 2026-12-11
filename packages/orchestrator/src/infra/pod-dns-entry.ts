import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { RESOURCE_CLOUDFLARE_TOKEN } from "../providers/dns/resource-token.js";
import type { HostSpec } from "../schema/host.js";
import { buildContext } from "../providers/context.js";
import { dnsProvider } from "../providers/dns/index.js";
import type { DnsTarget } from "../providers/dns/types.js";
import { loadCustomModules } from "./custom-load.js";

/**
 * What the rendered entry's `run()` calls for ONE developer's names: a small
 * program of its own (app `<host app>-pods`, stage = the developer's project),
 * so two developers provisioning at once never wait on one lock and a
 * provision never applies the host.
 *
 * The program declares exactly the names the developer holds NOW. A name that
 * is gone is deleted by the apply; with no names left the stage is removed.
 */
export interface PodDnsInput {
  spec: HostSpec;
  zone: string;
  names: string[];
  target: DnsTarget;
  /** Zone name → id, resolved on the runner by a provider that needs it. */
  zoneIds?: Record<string, string>;
  customModules?: Partial<Record<"compute" | "dns", string>>;
}

export async function orchestratorPodDns(
  input: PodDnsInput,
  secrets: Record<string, string>,
): Promise<Record<string, unknown>> {
  const { [RESOURCE_CLOUDFLARE_TOKEN]: resourceCf, ...rest } = secrets;
  // The DNS token writes the records, through a provider of its own: the
  // state home's token (which may be another one) never does.
  if (resourceCf) {
    const provider = new cloudflare.Provider("cloudflare-resources", {
      apiToken: resourceCf,
    });
    pulumi.runtime.registerResourceTransform((args) => {
      if (!args.type.startsWith("cloudflare:") || args.opts.provider)
        return undefined;
      return { props: args.props, opts: { ...args.opts, provider } };
    });
  }
  const custom = await loadCustomModules(input.customModules);
  const provider = dnsProvider(input.spec);
  if (!provider.declarePodRecords)
    throw new Error(
      `dns.provider ${provider.id} declares no per-developer records in a program`,
    );
  const ctx = buildContext({
    spec: input.spec,
    secrets: rest,
    cloudInit: "",
    zoneIds: input.zoneIds ?? {},
    ...(custom ? { custom } : {}),
  });
  provider.declarePodRecords(ctx, {
    names: input.names,
    zone: input.zone,
    target: input.target,
  });
  return {};
}
