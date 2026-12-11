import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import { withPriorType } from "./prior-type.js";

export interface GeneratedSecretArgs {
  /** Characters of the generated value. Default 48. */
  length?: number;
  /** Letters and digits only (some consumers refuse symbols). Default true. */
  alphanumeric?: boolean;
}

/**
 * A secret the stack mints and keeps (a signing key, a session secret). The
 * value is a Pulumi secret: other resources can read it, but it is never a
 * stack OUTPUT, and nothing here exposes it as one.
 */
export class GeneratedSecret extends pulumi.ComponentResource {
  readonly value: pulumi.Output<string>;

  constructor(
    name: string,
    args: GeneratedSecretArgs = {},
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super(
      "orchestrator:index:GeneratedSecret",
      name,
      {},
      withPriorType("GeneratedSecret", opts),
    );
    const pw = new random.RandomPassword(
      `${name}-value`,
      {
        length: args.length ?? 48,
        special: !(args.alphanumeric ?? true),
      },
      { parent: this },
    );
    this.value = pulumi.secret(pw.result);
    this.registerOutputs({});
  }
}
