import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { recordComment } from "../tags.js";
import { withPriorType } from "./prior-type.js";

export interface DnsRecordArgs {
  zoneId: pulumi.Input<string>;
  /** The record's full name (`api.example.com`). */
  name: pulumi.Input<string>;
  type: "A" | "AAAA" | "CNAME" | "TXT";
  content: pulumi.Input<string>;
  /** Proxied through Cloudflare. Default true for A/AAAA/CNAME. */
  proxied?: boolean;
  ttl?: number;
  app: string;
  stage: string;
  /** Replace by delete-then-create: two records of one name cannot coexist. Default true. */
  deleteBeforeReplace?: boolean;
}

/** One DNS record, tagged as managed here, replaced delete-first. */
export class DnsRecord extends pulumi.ComponentResource {
  readonly record: cloudflare.DnsRecord;

  constructor(
    name: string,
    args: DnsRecordArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super(
      "orchestrator:index:DnsRecord",
      name,
      {},
      withPriorType("DnsRecord", opts),
    );
    const proxied = args.proxied ?? args.type !== "TXT";
    this.record = new cloudflare.DnsRecord(
      `${name}-record`,
      {
        zoneId: args.zoneId,
        name: args.name,
        type: args.type,
        content: args.content,
        proxied,
        ttl: proxied ? 1 : (args.ttl ?? 300),
        comment: recordComment(args.app, args.stage),
      },
      {
        parent: this,
        deleteBeforeReplace: args.deleteBeforeReplace ?? true,
      },
    );
    this.registerOutputs({});
  }
}
