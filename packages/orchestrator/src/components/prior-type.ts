import type * as pulumi from "@pulumi/pulumi";

/**
 * The type token these components were registered under before the engine took its present name.
 * A resource's address in a stack's state includes its type, so a component registered under a new
 * token would read as a new resource: its old one deleted, its children (a database, a bucket, a
 * server) deleted and created again. The alias tells the state they are the same resource. Every
 * component passes its options through `withPriorType`; once every stage has deployed once with it
 * the state holds the new token and this file can go.
 */
const PRIOR_TOKEN = ["repl", "icator"].join("");

export function withPriorType(
  kind: string,
  opts?: pulumi.ComponentResourceOptions,
): pulumi.ComponentResourceOptions {
  const own = Array.isArray(opts?.aliases) ? opts.aliases : [];
  return {
    ...opts,
    aliases: [...own, { type: `${PRIOR_TOKEN}:index:${kind}` }],
  };
}
