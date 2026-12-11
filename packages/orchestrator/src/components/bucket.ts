import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { checkRegion } from "../policy.js";
import { withPriorType } from "./prior-type.js";

export interface BucketArgs {
  accountId: pulumi.Input<string>;
  /** The bucket's name. */
  bucket: string;
  /** R2 location hint. Immutable after create. Default `WNAM`. */
  location?: "WNAM" | "ENAM" | "WEUR" | "EEUR" | "APAC" | "OC";
  /** Protect from deletion. Default: the stage's protection. */
  protect?: boolean;
}

/** An R2 bucket. Data lives here, so it is protected unless the caller says otherwise. */
export class Bucket extends pulumi.ComponentResource {
  readonly bucket: cloudflare.R2Bucket;
  readonly name: pulumi.Output<string>;

  constructor(
    name: string,
    args: BucketArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super("orchestrator:index:Bucket", name, {}, withPriorType("Bucket", opts));
    checkRegion("Bucket", name, args.location ?? "WNAM");
    this.bucket = new cloudflare.R2Bucket(
      `${name}-bucket`,
      {
        accountId: args.accountId,
        name: args.bucket,
        location: args.location ?? "WNAM",
      },
      { parent: this, protect: args.protect ?? true },
    );
    this.name = this.bucket.name;
    this.registerOutputs({ name: this.name });
  }
}
