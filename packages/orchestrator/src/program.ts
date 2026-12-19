import { usesPrivateNetwork } from "./providers/access/index.js";
import * as pulumi from "@pulumi/pulumi";
import type { HostSpec } from "./schema/host.js";
import { renderCloudInit } from "./host/cloud-init.js";
import { tailscaleHostname } from "./host/layout.js";
import {
  buildContext,
  type ProgramOptions,
  type ProviderContext,
} from "./providers/context.js";
import { machineProvider } from "./providers/machine/index.js";
import { declareComposeHost } from "./runtime/compose/host.js";
import {
  declaresComposeRuntime,
  type ComposeHostFacts,
} from "./runtime/compose/host-spec.js";
import { ingressProvider } from "./providers/ingress/index.js";
import { dnsProvider } from "./providers/dns/index.js";
import { declareR2Buckets } from "./providers/resources/r2.js";
import { declareUpstashDatabases } from "./providers/resources/upstash.js";

/**
 * The HOST PROGRAM — a Pulumi program run by the infrastructure binary. It declares
 * only what belongs to the host (server, key, firewall, tunnel, DNS and the
 * host-stack backends), nothing of any product that runs on it.
 *
 * It runs from the working folder the orchestrator state prepares
 * (infra/workdir.ts); the code lives here with its tests. There is no
 * `pulumi.Config` read for secrets anywhere in it —
 * every value arrives RESOLVED from the runner (`ProgramInput`), which is
 * what lets `pulumi.runtime.setMocks` exercise the whole thing offline.
 *
 * OUTPUTS ARE THE ALLOW-LIST BELOW AND NOTHING ELSE. No secret is a stack
 * output, so `stack output --show-secrets` can never reach a credential: a
 * stack output is not a vault. The SSH key lives in
 * the secrets provider, the tunnel token is fetched on the runner
 * (ingress/cloudflare-tunnel.ts), and `no-secret-outputs.test.ts` pins that
 * no output is secret and no key is outside this list.
 */
export const OUTPUT_ALLOW_LIST = [
  "serverIp",
  "tunnelId",
  "tailscaleHostname",
  "hostSpec",
] as const;
type OutputName = (typeof OUTPUT_ALLOW_LIST)[number];

export interface ProgramInput {
  spec: HostSpec;
  /** Secret VALUES by name, resolved on the runner (providers/secrets). */
  secrets: Readonly<Record<string, string>>;
  /** Cloudflare zone name → id, resolved on the runner (dns/cloudflare.ts `resolveZoneId`). Needed only when the spec declares host records. */
  zoneIds?: Readonly<Record<string, string>>;
  options?: ProgramOptions;
  /** The owner's own DNS provider module, loaded by the entry (`dns.provider: custom`). */
  custom?: ProviderContext["custom"];
  /** The machine a program handed over (`machine.provider: exec`), asked for on the runner before the program runs. */
  machine?: ProviderContext["machine"];
  /**
   * The compose runtime's host facts (Traefik's file and image, the host's folder), read on the runner
   * where the engine's files are: the program runs in the stage's work folder and reads none.
   */
  composeHost?: ComposeHostFacts;
}

export type HostOutputs = Record<
  OutputName,
  pulumi.Output<unknown> | string | undefined
>;

/** The inline program: a closure over the resolved input. */
export function buildHostProgram(
  input: ProgramInput,
): () => Promise<HostOutputs> {
  return async () => {
    const spec = input.spec;
    const ctx = buildContext({
      spec,
      secrets: input.secrets,
      cloudInit: renderCloudInit(spec),
      zoneIds: input.zoneIds ?? {},
      ...(input.options ? { options: input.options } : {}),
      ...(input.custom ? { custom: input.custom } : {}),
      ...(input.machine ? { machine: input.machine } : {}),
    });

    // Compute.
    const machine = machineProvider(spec).declare(ctx);

    // The runtime's own resources on the host (Traefik, its network and files), where the stack declares them.
    if (declaresComposeRuntime(spec)) {
      if (!input.composeHost)
        throw new Error(
          `host ${spec.id}: its runtime is declared in this stack, and the run passed no host facts (runtime/compose/host-spec.ts composeHostFacts)`,
        );
      declareComposeHost(input.composeHost);
    }

    // Ingress.
    const ingress = ingressProvider(spec).declare(ctx);
    // The tunnel a gateway cluster shares, declared by the host that owns it: the gateway's one
    // record points at it, and a host with no cluster declares none.
    const gatewayTunnel = ingressProvider(spec).declareGatewayTunnel(ctx);

    // DNS: host records only (the gateway); container records are API writes.
    dnsProvider(spec).declareHostRecords(ctx, {
      tunnelId: ingress?.tunnelId,
      gatewayTunnelId: gatewayTunnel?.tunnelId,
      serverIp: machine.serverIp,
    });

    // Shared backends the host provides, `{ protect: true }`.
    declareR2Buckets(ctx);
    declareUpstashDatabases(ctx);

    return {
      serverIp: machine.serverIp,
      tunnelId: ingress?.tunnelId,
      tailscaleHostname: usesPrivateNetwork(spec)
        ? tailscaleHostname(spec)
        : undefined,
      // The NON-secret spec, so a host ref can
      // read it back (hostref.ts). It contains `secret:NAME` references and
      // never a value — that is the property the whole spec is built on.
      hostSpec: pulumi.output(spec),
    };
  };
}
