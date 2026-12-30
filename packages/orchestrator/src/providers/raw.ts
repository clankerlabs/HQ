import * as pulumi from "@pulumi/pulumi";

/**
 * A cloud resource declared by its TYPE TOKEN, without the vendor's SDK
 * package: the provider's plugin is fetched by its version, so an AWS resource
 * needs no 60 MB SDK in the engine's dependencies. The token, the inputs and the provider
 * version are all the engine sends.
 *
 * `outputs` names the properties the program READS back (an instance's id, an
 * address's public IP): Pulumi only resolves the outputs it was told to expect.
 */
export class RawResource extends pulumi.CustomResource {
  constructor(
    type: string,
    name: string,
    inputs: Record<string, pulumi.Input<unknown>>,
    outputs: readonly string[],
    opts: pulumi.CustomResourceOptions = {},
  ) {
    super(
      type,
      name,
      { ...Object.fromEntries(outputs.map((k) => [k, undefined])), ...inputs },
      opts,
    );
  }

  /** An output property declared in `outputs`. */
  out<T = string>(key: string): pulumi.Output<T> {
    const v = (this as unknown as Record<string, pulumi.Output<T> | undefined>)[
      key
    ];
    if (v === undefined)
      throw new Error(`RawResource: output \`${key}\` was not declared`);
    return v;
  }
}
