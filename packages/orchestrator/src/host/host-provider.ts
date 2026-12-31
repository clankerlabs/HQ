/**
 * A HOST PROVIDER of your own: the file a host spec points at
 * (`dns.provider: custom`) when the DNS you use is not one the engine ships.
 * It declares your names with any infrastructure provider package; the engine
 * runs it inside its own program and keeps its state.
 *
 *   // infra/host-provider.ts
 *   import * as dns from "@pulumi/<your dns>";
 *   import type { HostProvider } from "@clankerlabs/orchestrator";
 *
 *   export default {
 *     dns: {
 *       podRecords(ctx, pod) {
 *         for (const name of pod.names)
 *           new dns.Record(ctx.names.extra(name), { name, ...ctx.settings });
 *       },
 *     },
 *   } satisfies HostProvider;
 *
 * The package's version goes in the host spec (`providers: { <name>: "<version>" }`),
 * and its credential reaches it as an environment variable the spec names
 * (`dns.custom.env`), read from the host's own secret store.
 *
 * A MACHINE of your own is not a module: it is a program the engine asks for it
 * (`machine.provider: exec`, docs/hosts.md).
 *
 * Types only: nothing here is evaluated by the engine's own process.
 */

/** A value that may not be known until the program runs (an `Output` of the infrastructure SDK). */
export type Later<T> = T | PromiseLike<T> | { apply: unknown };

export interface HostProviderContext {
  host: { id: string; namePrefix: string; zones: string[] };
  /**
   * The LOGICAL names to give your resources. The engine refuses a state that
   * holds a resource it does not recognise, so use `names.extra(n)` for every
   * one you create.
   */
  names: {
    wildcardRecord: string;
    extra(name: string): string;
  };
  /** `dns.custom.settings`, exactly as written. */
  settings: Readonly<Record<string, unknown>>;
  /** A value of the host's secret store, by name (one `dns.custom.env` names). Throws when it is not stored. */
  secret(name: string): string;
}

/** What a name points at: an alias of a tunnel, or the host's own address. */
export interface HostDnsTarget {
  type: "CNAME" | "A";
  content: string;
  proxied: boolean;
}

export interface HostProvider {
  dns?: {
    /**
     * Records that belong to the HOST and live as long as it does: typically
     * one wildcard record per zone at the host's address, which covers every
     * name and makes `podRecords` unnecessary.
     */
    hostRecords?(
      ctx: HostProviderContext,
      target: { serverIp: Later<string> | undefined },
    ): void;
    /**
     * One developer's names. Called in that developer's OWN small program with
     * every name they hold now: declare a record per name. A name that is no
     * longer passed is removed by the engine, so there is nothing to delete.
     * Name each resource `ctx.names.extra(<hostname>)`.
     */
    podRecords?(
      ctx: HostProviderContext,
      pod: { names: string[]; zone: string; target: HostDnsTarget },
    ): void;
  };
}
