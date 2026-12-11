import * as pulumi from "@pulumi/pulumi";

/** What a transform sees of one resource before it is registered. */
export interface TransformArgs {
  /** The provider's type token (`cloudflare:index/r2Bucket:R2Bucket`). */
  readonly type: string;
  /** The resource's logical name. */
  readonly name: string;
  /** Its inputs. Edit a copy: return `props` to replace them. */
  readonly props: Record<string, unknown>;
  /** Its options (`protect`, `ignoreChanges`, …). Return `opts` to replace them. */
  readonly opts: pulumi.ResourceOptions;
}

export interface TransformResult {
  props?: Record<string, unknown>;
  opts?: pulumi.ResourceOptions;
}

export type Transform = (args: TransformArgs) => TransformResult | void;

/**
 * Edit every resource of a type as it is declared, whoever declares it: a
 * component's children included. This is how an organisation states a
 * convention once (labels, protection, a region) instead of repeating it in
 * each repository's components; `presets` are named transforms.
 *
 * A rule applies to resources declared AFTER the call, in this stage's run only
 * (it belongs to the program's root, so nothing carries over to another run),
 * so register rules at the top of `run(ctx)`. A resource a rule does not match
 * is untouched; the type is the provider's token, matched exactly or by a
 * regular expression. Rules run in registration order.
 */
export function transform(match: string | RegExp, edit: Transform): void {
  const matches =
    typeof match === "string"
      ? (type: string) => type === match
      : (type: string) => match.test(type);
  pulumi.runtime.registerStackTransformation((args) => {
    // Never a provider, never a component: only real resources carry inputs a convention may edit.
    if (
      args.type.startsWith("pulumi:") ||
      args.type.startsWith("orchestrator:") ||
      !matches(args.type)
    )
      return undefined;
    const out = edit({
      type: args.type,
      name: args.name,
      props: args.props as Record<string, unknown>,
      opts: args.opts,
    });
    if (!out) return undefined;
    return { props: out.props ?? args.props, opts: out.opts ?? args.opts };
  });
}
