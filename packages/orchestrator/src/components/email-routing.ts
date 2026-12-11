import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { withPriorType } from "./prior-type.js";

export interface EmailRoutingRuleArgs {
  /** The full address the rule matches (`requests@in.example.com`). */
  address: string;
  /** Hand the message to this Worker (its script name). */
  worker?: pulumi.Input<string>;
  /** Or forward it to these verified addresses. */
  forward?: string[];
}

export interface EmailRoutingArgs {
  zoneId: pulumi.Input<string>;
  /**
   * Turn receiving on for this domain of the zone (the apex or a subdomain):
   * the provider writes its MX and SPF records for that name. Exactly ONE
   * stage of one app declares it per domain; every other declaration adds
   * rules only. A subdomain leaves the apex's own mail untouched.
   */
  enable?: { domain: string };
  rules?: EmailRoutingRuleArgs[];
}

const ADDRESS =
  /^[a-z0-9][a-z0-9.+_-]*@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const DOMAIN =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** A rule's logical name: from its address, so reordering rules moves nothing. */
function ruleName(prefix: string, address: string): string {
  return `${prefix}-rule-${address.replace(/[^a-z0-9]+/g, "-")}`;
}

/**
 * Receiving mail on a zone: optionally turn routing on for one domain, and
 * route literal addresses to a Worker or to verified inboxes. Catch-all rules
 * exist only on a zone's apex, so this component offers literal rules only:
 * one per address, each removable with the stage that declared it.
 */
export class EmailRouting extends pulumi.ComponentResource {
  readonly rules: cloudflare.EmailRoutingRule[] = [];

  constructor(
    name: string,
    args: EmailRoutingArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super(
      "orchestrator:index:EmailRouting",
      name,
      {},
      withPriorType("EmailRouting", opts),
    );
    if (args.enable) {
      if (!DOMAIN.test(args.enable.domain))
        throw new Error(
          `EmailRouting \`${name}\`: \`enable.domain\` must be a domain, got \`${args.enable.domain}\``,
        );
      new cloudflare.EmailRoutingDns(
        `${name}-dns`,
        { zoneId: args.zoneId, name: args.enable.domain },
        // The records it writes are the domain's mail: never removed by accident.
        { parent: this, protect: true, retainOnDelete: true },
      );
    }
    const seen = new Set<string>();
    for (const r of args.rules ?? []) {
      if (!ADDRESS.test(r.address))
        throw new Error(
          `EmailRouting \`${name}\`: \`${r.address}\` is not a lower-case address`,
        );
      if (seen.has(r.address))
        throw new Error(
          `EmailRouting \`${name}\`: \`${r.address}\` has two rules`,
        );
      seen.add(r.address);
      if (!r.worker === !r.forward?.length)
        throw new Error(
          `EmailRouting \`${name}\`: the rule for \`${r.address}\` needs exactly one of \`worker\` or \`forward\``,
        );
      this.rules.push(
        new cloudflare.EmailRoutingRule(
          ruleName(name, r.address),
          {
            zoneId: args.zoneId,
            name: r.address,
            enabled: true,
            matchers: [{ type: "literal", field: "to", value: r.address }],
            actions: r.worker
              ? [{ type: "worker", values: [r.worker] }]
              : [{ type: "forward", values: r.forward! }],
          },
          { parent: this },
        ),
      );
    }
    this.registerOutputs({});
  }
}
