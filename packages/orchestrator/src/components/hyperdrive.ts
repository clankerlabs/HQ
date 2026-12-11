import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { withPriorType } from "./prior-type.js";

export interface HyperdriveArgs {
  accountId: pulumi.Input<string>;
  /** The configuration's name. Default: the component's name. */
  configName?: string;
  /** The database the edge connects to. */
  origin: {
    host: pulumi.Input<string>;
    /** Default 5432. */
    port?: pulumi.Input<number>;
    database: pulumi.Input<string>;
    user: pulumi.Input<string>;
    /** A plain string, an Output or a secret. Stored as a secret; never an output of this component. */
    password: pulumi.Input<string>;
  };
  /** Query caching. Default: off. */
  caching?: {
    disabled?: boolean;
    maxAge?: number;
    staleWhileRevalidate?: number;
  };
  /** The most connections the edge opens to the database at once. */
  originConnectionLimit?: pulumi.Input<number>;
  /** Protect from deletion. Default: the stage's protection. */
  protect?: boolean;
}

/**
 * A pooled connection from the edge to a Postgres database. Outputs are the
 * configuration's `id` and `name`: the password goes in and stays in, as a secret.
 */
export class Hyperdrive extends pulumi.ComponentResource {
  readonly config: cloudflare.HyperdriveConfig;
  readonly id: pulumi.Output<string>;
  readonly name: pulumi.Output<string>;

  constructor(
    name: string,
    args: HyperdriveArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super(
      "orchestrator:index:Hyperdrive",
      name,
      {},
      withPriorType("Hyperdrive", opts),
    );
    this.config = new cloudflare.HyperdriveConfig(
      `${name}-config`,
      {
        accountId: args.accountId,
        name: args.configName ?? name,
        origin: {
          scheme: "postgres",
          host: args.origin.host,
          port: args.origin.port ?? 5432,
          database: args.origin.database,
          user: args.origin.user,
          password: pulumi.secret(args.origin.password),
        },
        caching: { disabled: true, ...args.caching },
        originConnectionLimit: args.originConnectionLimit,
      },
      { parent: this, protect: args.protect ?? true },
    );
    this.id = this.config.id;
    this.name = this.config.name;
    this.registerOutputs({ id: this.id, name: this.name });
  }
}
