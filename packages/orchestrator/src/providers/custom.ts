import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import type {
  HostDnsTarget,
  HostProvider,
  HostProviderContext,
} from "../index.js";
import type { HostSpec } from "../schema/host.js";
import { secretName } from "../schema/refs.js";
import type { ProviderContext } from "./context.js";
import { firewallRules } from "./compute/firewall.js";

/**
 * `provider: custom` — a provider that is NOT the engine's: a module in the
 * owner's repository (`compute.custom.module`, `dns.custom.module`) whose
 * default export is a `HostProvider` of the framework package. The engine
 * bundles it, runs it inside its own program, and treats what it declares like
 * any other provider's resources: same state, same plan gate, same ownership
 * check. Adding a cloud no longer means changing the engine.
 *
 * What the spec decides, and the module does not: which provider packages are
 * installed (`providers`, at exact versions), which credentials are put in its
 * environment (`custom.env`), and what its resources may be called (the
 * standard logical names, or `custom-…`). This is a contract, not a sandbox:
 * the module is the owner's own code, run with the owner's own credentials.
 */

/** The prefix every extra resource of a custom module carries, so the ownership check knows it. */
export const CUSTOM_NAME_PREFIX = "custom-";

export function customResourceName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) throw new Error(`names.extra(${JSON.stringify(name)}) is empty`);
  return `${CUSTOM_NAME_PREFIX}${slug}`;
}

export type CustomKind = "compute" | "dns";

/** The modules a spec names, by kind (absent when the spec uses none). */
export function customModules(
  spec: HostSpec,
): Partial<Record<CustomKind, string>> {
  return {
    ...(spec.compute.provider === "custom" && spec.compute.custom
      ? { compute: spec.compute.custom.module }
      : {}),
    ...(spec.dns.provider === "custom" && spec.dns.custom
      ? { dns: spec.dns.custom.module }
      : {}),
  };
}

export function usesCustomProvider(spec: HostSpec): boolean {
  return Object.keys(customModules(spec)).length > 0;
}

/**
 * Where a spec was read from, so a relative module path means "beside the
 * spec". Kept OFF the spec itself: the spec is an output of the host's state,
 * and a runner's absolute path in it would differ on every machine.
 */
const SPEC_DIRS = new WeakMap<HostSpec, string>();

export function rememberSpecDir(spec: HostSpec, dir: string): void {
  SPEC_DIRS.set(spec, dir);
}

/** The folder a spec's relative paths start from: where it was read, else `<root>/hosts`. */
export function specDirOf(spec: HostSpec, root: string): string {
  return SPEC_DIRS.get(spec) ?? path.join(root, "hosts");
}

/** A module path in the spec is relative to the spec's own folder. */
export function resolveModule(module: string, specDir: string): string {
  return path.isAbsolute(module) ? module : path.resolve(specDir, module);
}

/** The environment a custom block asks for, from the host's secret store. */
export function customEnv(
  env: Readonly<Record<string, string>>,
  get: (ref: string) => string | undefined,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).map(([name, ref]) => [name, get(ref)]),
  );
}

export function customSecretRefs(
  env: Readonly<Record<string, string>>,
  why: string,
): { ref: string; why: string }[] {
  return Object.entries(env).map(([name, ref]) => ({
    ref,
    why: `${why} (the provider's \`${name}\`)`,
  }));
}

/** What the adopter's module is handed: a small, stable view, never the engine's own context. */
export function customContext(
  ctx: ProviderContext,
  kind: CustomKind,
): HostProviderContext {
  const { spec, names, cloud } = ctx;
  const block = kind === "compute" ? spec.compute.custom : spec.dns.custom;
  // Only the secrets THIS block names reach the module, never the whole store.
  const allowed = new Set(
    Object.values(block?.env ?? {}).map((ref) => secretName(ref)),
  );
  return {
    host: {
      id: spec.id,
      namePrefix: spec.namePrefix,
      zones: [...spec.dns.zones],
    },
    names: {
      server: names.server,
      firewall: names.firewall,
      sshKey: names.sshKey,
      address: names.address,
      wildcardRecord: names.wildcardRecord,
      extra: customResourceName,
    },
    cloudNames: {
      server: cloud.server,
      firewall: cloud.firewall,
      sshKey: cloud.sshKey,
    },
    publicKey: (
      ctx.secrets[secretName(spec.compute.sshKeyFrom.publicKey)] ?? ""
    ).trim(),
    firstBoot: ctx.cloudInit,
    firewall: firewallRules(ctx),
    settings: block?.settings ?? {},
    secret(name: string): string {
      const value = allowed.has(name) ? ctx.secrets[name] : undefined;
      if (!value)
        throw new Error(
          `secret \`${name}\` is not available to this provider module: name it in \`${kind}.custom.env\` and store it`,
        );
      return value;
    },
  };
}

function loaded(ctx: ProviderContext, kind: CustomKind): HostProvider {
  const mod = ctx.custom?.[kind];
  if (!mod)
    throw new Error(
      `host ${ctx.spec.id}: the ${kind} provider module was not loaded (\`${kind}.custom.module\`)`,
    );
  return mod;
}

export function declareCustomCompute(ctx: ProviderContext): {
  serverIp: pulumi.Output<string>;
} {
  const declare = loaded(ctx, "compute").compute?.declare;
  if (!declare)
    throw new Error(
      `host ${ctx.spec.id}: ${ctx.spec.compute.custom?.module} exports no \`compute.declare\``,
    );
  const result = declare(customContext(ctx, "compute"));
  if (!result || result.serverIp === undefined)
    throw new Error(
      `host ${ctx.spec.id}: \`compute.declare\` must return \`{ serverIp }\`, the address the server answers on`,
    );
  return {
    serverIp: pulumi.output(result.serverIp as pulumi.Input<string>),
  };
}

export function declareCustomHostRecords(
  ctx: ProviderContext,
  target: { serverIp: pulumi.Output<string> | undefined },
): void {
  loaded(ctx, "dns").dns?.hostRecords?.(customContext(ctx, "dns"), target);
}

/** Does the loaded module write a record per developer name? (Otherwise its host records, a wildcard, cover them.) */
export function declareCustomPodRecords(
  ctx: ProviderContext,
  pod: { names: string[]; zone: string; target: HostDnsTarget },
): void {
  const fn = loaded(ctx, "dns").dns?.podRecords;
  if (!fn)
    throw new Error(
      `host ${ctx.spec.id}: ${ctx.spec.dns.custom?.module} exports no \`dns.podRecords\` — set \`dns.custom.settings\` aside and declare a wildcard in \`dns.hostRecords\`, or add it`,
    );
  fn(customContext(ctx, "dns"), pod);
}
