import * as pulumi from "@pulumi/pulumi";
import * as hcloud from "@pulumi/hcloud";
import { checkLabels, checkRegion } from "../policy.js";
import { withPriorType } from "./prior-type.js";

export interface ServerArgs {
  /** The machine's OpenSSH public key (`ssh-ed25519 AAAA…`). The private half never reaches this component. */
  sshPublicKey: pulumi.Input<string>;
  /**
   * The address ranges allowed to reach ports 80 and 443 (the edge network's
   * published ranges, IPv4 and IPv6). Required and never empty: an empty list
   * would close the origin, so it fails the run instead.
   */
  cloudflareRanges: pulumi.Input<pulumi.Input<string>[]>;
  /** Also open port 22 to the world. Default false: reach the machine over a private network instead. */
  ssh?: boolean;
  /** The machine's size (`cx22`, `cax11`, …). */
  serverType: pulumi.Input<string>;
  /** The data centre (`hel1`, `nbg1`, `ash`, …). */
  location: pulumi.Input<string>;
  /** The operating-system image. Default `ubuntu-24.04`. */
  image?: pulumi.Input<string>;
  /** First-boot script (cloud-init). Changing it replaces the machine. */
  userData?: pulumi.Input<string>;
  /** Extra labels; `managed-by` is always set. */
  labels?: Record<string, pulumi.Input<string>>;
  /** The machine's name on the provider. Default: the component's name. */
  hostname?: string;
  /** Protect the machine from deletion. Default true; pass the stage's protection. */
  protect?: boolean;
}

/** The label every machine this framework makes carries (label values cannot hold `/`). */
const SERVER_MANAGED_BY = "hq-infra";

const EVERYWHERE = ["0.0.0.0/0", "::/0"];

/**
 * One server behind a locked-down firewall: only ping, plus ports 80 and 443 from
 * the edge network's ranges you pass in. Nothing else is open, port 22 included,
 * unless `ssh: true`. Resource names are `<name>-ssh-key`, `<name>-firewall` and
 * `<name>-server`, so they stay stable as long as the component's name does.
 * The only output is `ip`.
 */
export class Server extends pulumi.ComponentResource {
  readonly sshKey: hcloud.SshKey;
  readonly firewall: hcloud.Firewall;
  readonly server: hcloud.Server;
  readonly ip: pulumi.Output<string>;

  constructor(
    name: string,
    args: ServerArgs,
    opts?: pulumi.ComponentResourceOptions,
  ) {
    super("orchestrator:index:Server", name, {}, withPriorType("Server", opts));
    const hostname = args.hostname ?? name;
    checkRegion("Server", name, args.location);
    checkLabels("Server", name, args.labels);

    const empty = `Server ${name}: cloudflareRanges is empty; refusing to close ports 80 and 443`;
    // A plain list fails at once, before any resource is registered; an Output fails when it resolves.
    if (
      Array.isArray(args.cloudflareRanges) &&
      args.cloudflareRanges.length === 0
    )
      throw new Error(empty);
    const ranges = pulumi.output(args.cloudflareRanges).apply((r) => {
      if (r.length === 0) throw new Error(empty);
      return r;
    });

    this.sshKey = new hcloud.SshKey(
      `${name}-ssh-key`,
      { name: `${hostname}-key`, publicKey: args.sshPublicKey },
      { parent: this },
    );

    const rules: hcloud.types.input.FirewallRule[] = [
      {
        direction: "in",
        protocol: "icmp",
        sourceIps: EVERYWHERE,
        description: "Ping",
      },
      {
        direction: "in",
        protocol: "tcp",
        port: "80",
        sourceIps: ranges,
        description: "HTTP: edge network only",
      },
      {
        direction: "in",
        protocol: "tcp",
        port: "443",
        sourceIps: ranges,
        description: "HTTPS: edge network only",
      },
    ];
    if (args.ssh === true)
      rules.push({
        direction: "in",
        protocol: "tcp",
        port: "22",
        sourceIps: EVERYWHERE,
        description: "SSH",
      });
    this.firewall = new hcloud.Firewall(
      `${name}-firewall`,
      { name: `${hostname}-firewall`, rules },
      { parent: this },
    );

    this.server = new hcloud.Server(
      `${name}-server`,
      {
        name: hostname,
        serverType: args.serverType,
        image: args.image ?? "ubuntu-24.04",
        location: args.location,
        sshKeys: [this.sshKey.name],
        firewallIds: [this.firewall.id.apply((id) => parseInt(id, 10))],
        userData: args.userData,
        labels: { ...args.labels, "managed-by": SERVER_MANAGED_BY },
      },
      { parent: this, protect: args.protect ?? true },
    );

    this.ip = this.server.ipv4Address;
    this.registerOutputs({ ip: this.ip });
  }
}
