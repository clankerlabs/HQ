import { hostProviderKeys } from "../src/providers/packages.js";
import {
  providerPins,
  renderEntry,
  renderInstallEntry,
} from "../src/infra/workdir.js";
import { HostSpecSchema } from "../src/schema/host.js";
import { freshSpec, loadSpec, REPO_ROOT } from "./helpers/specs.js";
import { requiredSecrets } from "../src/schema/preflight.js";
import * as path from "node:path";

/**
 * A program imports every provider package it might use, so they all must be
 * INSTALLED; but the binary initialises (and, for Cloudflare, validates a token
 * for) every provider it is TOLD about. A folder-home host is told only the ones
 * its spec uses, so a vendor-free spec needs no vendor credential to plan.
 */
describe("hostProviderKeys", () => {
  const base = freshSpec();
  const vendorFree = HostSpecSchema.parse({
    ...JSON.parse(JSON.stringify(base)),
    machine: { provider: "existing", firewall: { ssh: true } },
    runtime: "compose",
    transport: {
      provider: "ssh",
      ssh: {
        address: "198.51.100.7",
        user: "ubuntu",
      },
    },
    ingress: { provider: "none" },
    dns: { provider: "manual", zones: base.dns.zones },
    access: { provider: "none" },
  });

  it("the reference host (Hetzner, tunnel, Cloudflare DNS) uses hcloud, cloudflare and random", () => {
    expect(hostProviderKeys(base)).toEqual(["cloudflare", "hcloud", "random"]);
  });

  it("a vendor-free host uses none; a gateway name on Cloudflare DNS, a bucket or a database each add theirs", () => {
    expect(hostProviderKeys(vendorFree)).toEqual([]);
    const withBucket = HostSpecSchema.parse({
      ...JSON.parse(JSON.stringify(vendorFree)),
      resources: { r2: [{ name: "clanker-data" }], upstash: [] },
    });
    expect(hostProviderKeys(withBucket)).toEqual(["cloudflare"]);
  });

  it("the entry initialises the subset; the install twin installs every pinned package", () => {
    const all = providerPins();
    const some = Object.fromEntries(
      Object.entries(all).filter(([k]) => k === "hcloud"),
    );
    const opts = {
      app: "a",
      home: "local" as const,
      removal: "remove" as const,
      providers: some,
      installProviders: all,
    };
    const entry = renderEntry({
      ...opts,
      module: "/m.ts",
      exportName: "x",
      inputFile: "/i.json",
    });
    const install = renderInstallEntry(opts);
    expect(entry).toContain(`providers: ${JSON.stringify(some)}`);
    expect(entry).not.toContain("cloudflare");
    for (const k of Object.keys(all)) expect(install).toContain(`"${k}"`);
  });

  it("the shipped vendor-free example names no vendor: no provider package, only the host's own keypair as secrets", () => {
    const example = loadSpec(
      path.join(REPO_ROOT, "examples", ".hq", "hosts", "vendor-free.yml"),
    );
    expect(example.machine.provider).toBe("existing");
    expect(example.ingress.provider).toBe("direct");
    expect(example.dns.provider).toBe("manual");
    expect(example.state.orchestrator?.backend).toBe("file");
    expect(hostProviderKeys(example)).toEqual([]);
    expect(requiredSecrets(example).map((r) => r.name)).toEqual([
      "hostSshPrivateKey",
      "hostSshPublicKey",
    ]);
  });
});
