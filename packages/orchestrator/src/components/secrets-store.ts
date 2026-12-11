import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { withPriorType } from "./prior-type.js";

export interface SecretsStoreArgs {
  accountId: pulumi.Input<string>;
  /** The store's name. Default: the component's name. */
  storeName?: string;
  /** The secret's name inside the store (what a worker's binding looks up). */
  secretName: string;
  /** The key-encryption key. A plain string, an Output or a secret; stored as a secret and never an output. */
  value: pulumi.Input<string>;
  /** Who may read it. Default `["workers"]`. */
  scopes?: string[];
  comment?: string;
  /**
   * Put the secret into a store another stack already owns (an account may hold
   * only one). This component then creates no store and cannot delete it.
   */
  existingStoreId?: pulumi.Input<string>;
  /** Protect the store and the key from deletion: losing the key loses what it wraps. Default true. */
  protect?: boolean;
}

/**
 * A secrets store holding one secret, the key-encryption key edge workers read.
 * Outputs are `storeId` and `secretName`; the value is never one.
 */
export class SecretsStore extends pulumi.ComponentResource {
  /** Absent when `existingStoreId` was given. */
  readonly store: cloudflare.SecretsStore | undefined;
  readonly secret: cloudflare.SecretsStoreSecret;
  readonly storeId: pulumi.Output<string>;
  readonly secretName: pulumi.Output<string>;

  constructor(
    name: string,
    args: SecretsStoreArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super(
      "orchestrator:index:SecretsStore",
      name,
      {},
      withPriorType("SecretsStore", opts),
    );
    const protect = args.protect ?? true;
    this.store = args.existingStoreId
      ? undefined
      : new cloudflare.SecretsStore(
          `${name}-store`,
          { accountId: args.accountId, name: args.storeName ?? name },
          { parent: this, protect },
        );
    const storeId = args.existingStoreId ?? this.store!.id;
    this.secret = new cloudflare.SecretsStoreSecret(
      `${name}-secret`,
      {
        accountId: args.accountId,
        storeId,
        name: args.secretName,
        value: pulumi.secret(args.value),
        scopes: args.scopes ?? ["workers"],
        comment: args.comment,
      },
      { parent: this, protect },
    );
    this.storeId = pulumi.output(storeId);
    this.secretName = this.secret.name;
    this.registerOutputs({
      storeId: this.storeId,
      secretName: this.secretName,
    });
  }
}
