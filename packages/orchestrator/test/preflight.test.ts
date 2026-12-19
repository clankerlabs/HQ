import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { requiredSecrets } from "../src/schema/preflight.js";
import { HostSpecSchema } from "../src/schema/host.js";
import type { ResolvedManifest } from "../src/schema/resolved.js";

/**
 * The required-secrets list is DERIVED from the specs, so a provider that is
 * not in use asks for nothing (an `existing` machine needs no Hetzner token) and
 * every name a manifest lists under env.secrets is demanded by name.
 */
const HOST = yaml.parse(
  fs.readFileSync(
    path.join(__dirname, "fixtures", "manifests", "hosts", "acme-hel1.yml"),
    "utf8",
  ),
);
const MANIFEST = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "fixtures", "resolved", "storefront.json"),
    "utf8",
  ),
) as ResolvedManifest;

const names = (h: unknown, m?: ResolvedManifest) =>
  requiredSecrets(HostSpecSchema.parse(h), m).map((s) => s.name);

describe("requiredSecrets", () => {
  it("a hetzner + tunnel + tailscale host needs exactly the provisioning credentials", () => {
    expect(names(HOST)).toEqual([
      "hetznerToken",
      "hostSshPrivateKey",
      "hostSshPublicKey",
      "cloudflareApiKey",
      "tailscaleOAuthClientId",
      "tailscaleOAuthClientSecret",
    ]);
  });

  it("an existing server reached over ssh with no tailnet needs no hetzner or tailscale credential", () => {
    const h = {
      ...HOST,
      machine: { provider: "existing", firewall: { ssh: true } },
      runtime: "compose",
      transport: { provider: "ssh", ssh: { address: "10.0.0.1" } },
      access: { provider: "none" },
    };
    const n = names(h);
    expect(n).not.toContain("hetznerToken");
    expect(n).not.toContain("tailscaleOAuthClientId");
    expect(n).toContain("hostSshPrivateKey");
  });

  it("the manifest adds env.secrets by exact name, and the GitHub App pair when access.github.org is set", () => {
    const m = {
      ...MANIFEST,
      env: { ...MANIFEST.env, secrets: ["APP_KEY"] },
      access: { ...MANIFEST.access, github: { org: "acme" } },
    };
    const n = names(HOST, m);
    expect(n).toEqual(
      expect.arrayContaining([
        "APP_KEY",
        "gatewayAppId",
        "gatewayAppPrivateKey",
      ]),
    );
  });

  it("access.github.users needs no GitHub App", () => {
    const m = {
      ...MANIFEST,
      access: { ...MANIFEST.access, github: { users: ["octocat"] } },
    };
    expect(names(HOST, m)).not.toContain("gatewayAppPrivateKey");
  });

  it("every entry says WHY (an unexplained key is a list nobody reads)", () => {
    for (const s of requiredSecrets(HostSpecSchema.parse(HOST), MANIFEST)) {
      expect(s.why.length).toBeGreaterThan(10);
      expect(["host", "manifest"]).toContain(s.from);
    }
  });

  it("never carries the two guards that belong to one app's repository", () => {
    // `assertDevHostBucketIsScoped` and `assertDevHostAppSubdomain` stay in
    // that app's repository; the factory has neither a delete hook nor an app site.
    const src = fs.readFileSync(
      path.join(__dirname, "..", "src", "schema", "preflight.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/export function assertDevHost/);
    expect(src).not.toMatch(/-dev-host"/);
  });
});
