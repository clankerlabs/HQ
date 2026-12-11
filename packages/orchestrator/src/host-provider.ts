/**
 * A HOST PROVIDER of your own: the file a host spec points at
 * (`compute.provider: custom`, `dns.provider: custom`) when the cloud you run
 * on is not one the engine ships. It declares your server and, if you want,
 * your names, with any infrastructure provider package; the engine runs it
 * inside its own program, keeps its state, and does everything after the
 * server exists (logging in, configuring it, the containers) exactly as it does
 * on every other cloud.
 *
 *   // infra/host-provider.ts
 *   import * as cloud from "@pulumi/<your cloud>";
 *   import type { HostProvider } from "@clankerlabs/orchestrator";
 *
 *   export default {
 *     compute: {
 *       declare(ctx) {
 *         const server = new cloud.Server(ctx.names.server, {
 *           name: ctx.cloudNames.server,
 *           userData: ctx.firstBoot,
 *           ...ctx.settings,
 *         });
 *         return { serverIp: server.ipv4Address };
 *       },
 *     },
 *   } satisfies HostProvider;
 *
 * The package's version goes in the host spec (`providers: { <name>: "<version>" }`),
 * and its credential reaches it as an environment variable the spec names
 * (`compute.custom.env`), read from the host's own secret store.
 *
 * Types only: nothing here is evaluated by the engine's own process.
 */

/** A value that may not be known until the program runs (an `Output` of the infrastructure SDK). */
export type Later<T> = T | PromiseLike<T> | { apply: unknown };

/** One inbound rule the host needs open. The same list is given to every cloud. */
export interface HostFirewallRule {
  direction: "in";
  protocol: "tcp" | "udp" | "icmp";
  /** `"22"`, or a range `"60000-61000"`; absent for `icmp`. */
  port?: string;
  sourceIps: string[];
  description: string;
}

export interface HostProviderContext {
  host: { id: string; namePrefix: string; zones: string[] };
  /**
   * The LOGICAL names to give your resources. The engine refuses a state that
   * holds a resource it does not recognise, so use these, or `names.extra(n)`
   * for anything else you create.
   */
  names: {
    server: string;
    firewall: string;
    sshKey: string;
    address: string;
    wildcardRecord: string;
    extra(name: string): string;
  };
  /** Names for the cloud side (`<namePrefix>`, `<namePrefix>-firewall`, `<namePrefix>-key`). */
  cloudNames: { server: string; firewall: string; sshKey: string };
  /** The public half of the key the engine logs in with. */
  publicKey: string;
  /** The first-boot script (cloud-init user data). It holds no secret. */
  firstBoot: string;
  /** What must be reachable from outside, from the spec's `compute.firewall` lines. */
  firewall: HostFirewallRule[];
  /** `compute.custom.settings` (or `dns.custom.settings`), exactly as written. */
  settings: Readonly<Record<string, unknown>>;
  /** A value of the host's secret store, by name. Throws when it is not stored. */
  secret(name: string): string;
}

/** What a name points at: an alias of a tunnel, or the host's own address. */
export interface HostDnsTarget {
  type: "CNAME" | "A";
  content: string;
  proxied: boolean;
}

export interface HostProvider {
  compute?: {
    /** Declare the server (and its firewall, key, address); return where it answers. */
    declare(ctx: HostProviderContext): { serverIp: Later<string> };
  };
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
