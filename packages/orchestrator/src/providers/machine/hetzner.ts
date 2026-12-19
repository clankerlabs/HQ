import * as pulumi from "@pulumi/pulumi";
import * as hcloud from "@pulumi/hcloud";
import { secretValue, type ProviderContext } from "../context.js";
import { sshSettings } from "../../schema/host.js";

/**
 * `machine.provider: hetzner` — the SSH key, the firewall and the server.
 * Three deliberate choices:
 *
 *   - The SshKey's public key comes from the SECRETS PROVIDER,
 *     not from a `tls.PrivateKey` resource whose private half then had to be
 *     exported as a secret output. `host up` mints the pair on the runner
 *     before the first apply and stores it there (host/engine.ts
 *     `ensureHostKeypair`), so no operator ever handles the private half.
 *   - `userData` is the minimal, secret-free first-boot script
 *     (host/cloud-init.ts). It is ForceNew, and an ignored input (below), so
 *     an edit to it reaches new servers only; a running one is never
 *     replaced over it. It is a golden (test/cloud-init.golden.test.ts).
 *   - The dead `letsEncryptEmail` / `githubPat` inputs are gone.
 *
 * No `protect`, no `ignoreChanges`: the host is built fresh by this program
 * and torn down by `orchestrator host down`. The data-bearing
 * backends (resources/*) are the protected ones, not the box.
 */
export { firewallRules } from "./firewall.js";
import { firewallRules } from "./firewall.js";

export interface HetznerHost {
  server: hcloud.Server;
  serverIp: pulumi.Output<string>;
}

export function declareHetznerHost(ctx: ProviderContext): HetznerHost {
  const { spec, names, cloud } = ctx;
  const hz = spec.machine.hetzner;
  if (spec.machine.provider !== "hetzner" || !hz)
    throw new Error("declareHetznerHost needs `machine.provider: hetzner`");
  const sshKey = new hcloud.SshKey(names.sshKey, {
    name: cloud.sshKey,
    publicKey: secretValue(
      ctx,
      sshSettings(spec).publicKey,
      "the host root public key",
    ).trim(),
  });

  const firewall = new hcloud.Firewall(names.firewall, {
    name: cloud.firewall,
    rules: firewallRules(ctx),
  });

  const server = new hcloud.Server(names.server, {
    name: cloud.server,
    image: hz.image,
    serverType: hz.serverType,
    location: hz.location,
    userData: ctx.cloudInit,
    firewallIds: [firewall.id.apply((id) => parseInt(id, 10))],
    sshKeys: [sshKey.name],
  });

  return { server, serverIp: server.ipv4Address };
}

/**
 * Inputs this cloud never returns on a read (user data, ssh keys, image and
 * creation-only flags): never diffed, so a running server is not replaced over
 * them (`providers/ignored-inputs.ts`).
 */
export const HETZNER_IGNORED_INPUTS: Readonly<Record<string, string[]>> = {
  "hcloud:index/server:Server": [
    "userData",
    "sshKeys",
    "image",
    "allowDeprecatedImages",
    "ignoreRemoteFirewallIds",
    "keepDisk",
    "shutdownBeforeDeletion",
  ],
};
