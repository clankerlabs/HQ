import type { HostSpec } from "../schema/host.js";
import { cloudNames, logicalNames, type LogicalNames } from "../host/layout.js";

/**
 * What every Pulumi-side provider receives. Built once by `program.ts`
 * from the host spec plus the RUNNER-resolved values (secrets, zone ids,
 * the rendered cloud-init), so a provider never reads `pulumi.Config`,
 * never calls a cloud API at plan time and never sees a `secret:NAME`
 * reference — it sees the value the runner already resolved.
 */
export interface ProgramOptions {
  /**
   * `orchestrator resources destroy` step 1: flip `protect` off on these
   * resource NAMES (as spelled in `resources.r2[].name` / `.upstash[].name`)
   * so the next `up` may delete them. Every other resource keeps its flag.
   */
  unprotect?: readonly string[];
  /** Step 3: leave these resource names out of the program entirely, so `up` deletes them. */
  exclude?: readonly string[];
  /**
   * `host up`'s FIRST apply on a host that is not yet on the tailnet: open
   * TCP/22 publicly for the one converge that joins it, then apply again
   * without this flag so the firewall closes (host/engine.ts `hostUp`).
   * Never set by `host converge`, never persisted: the committed spec is the
   * closed state.
   */
  sshBootstrap?: boolean;
  /**
   * `host down`'s FIRST apply: the host's own protected records are declared
   * unprotected, so the removal that follows can delete them. Never set by
   * any other verb, never persisted: a record is protected for as long as the
   * host is meant to exist.
   */
  teardown?: boolean;
}

export interface ProviderContext {
  spec: HostSpec;
  names: LogicalNames;
  cloud: ReturnType<typeof cloudNames>;
  /** Runner-resolved secret VALUES by name (providers/secrets). */
  secrets: Readonly<Record<string, string>>;
  /** The rendered first-boot script (host/cloud-init.ts) — no secret inside it. */
  cloudInit: string;
  /** Cloudflare zone name → zone id, resolved on the runner (dns/cloudflare.ts). */
  zoneIds: Readonly<Record<string, string>>;
  options: ProgramOptions;
  /** The owner's own DNS provider module, already loaded (`dns.provider: custom`, providers/custom.ts). */
  custom?: Partial<Record<"dns", import("../index.js").HostProvider>>;
  /**
   * The machine a program handed over (`machine.provider: exec`), as the runner asked for it before the
   * program ran; absent while the program holds none (a preview, a removal).
   */
  machine?: { address: string };
}

export function buildContext(
  input: Omit<ProviderContext, "names" | "cloud" | "options"> & {
    options?: ProgramOptions;
  },
): ProviderContext {
  return {
    ...input,
    names: logicalNames(),
    cloud: cloudNames(input.spec),
    options: input.options ?? {},
  };
}

/** The value behind a `secret:NAME` reference, or a plan-time error naming it. */
export function secretValue(
  ctx: ProviderContext,
  ref: string,
  why: string,
): string {
  const name = ref.startsWith("secret:") ? ref.slice("secret:".length) : ref;
  const v = ctx.secrets[name];
  if (!v)
    throw new Error(
      `secret \`${name}\` (${why}) was not resolved before the program ran — the secrets provider must be asked for every name in requiredSecrets()`,
    );
  return v;
}
