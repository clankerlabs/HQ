import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { requiredSecrets } from "../src/schema/preflight.ts";
import { HostSpecSchema } from "../src/schema/host.ts";
import type { ResolvedManifest } from "../src/schema/resolved.ts";

/**
 * The required-secrets list is DERIVED from the specs, so a provider that is
 * not in use asks for nothing (an `existing` machine needs no Hetzner token) and
 * every name a manifest lists under env.secrets is demanded by name.
 */
const HOST = yaml.parse(
  fs.readFileSync(
    path.join(
      import.meta.dirname,
      "fixtures",
      "manifests",
      "hosts",
      "acme-hel1.yml",
    ),
    "utf8",
  ),
);
const MANIFEST = JSON.parse(
  fs.readFileSync(
    path.join(import.meta.dirname, "fixtures", "resolved", "storefront.json"),
    "utf8",
  ),
) as ResolvedManifest;

const names = (h: unknown, m?: ResolvedManifest) =>
  requiredSecrets(HostSpecSchema.parse(h), m).map((s) => s.name);

describe("requiredSecrets", () => {
  it("a hetzner + tunnel + tailscale host needs exactly the provisioning credentials", () => {
    assert.deepEqual(names(HOST), [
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
    assert.ok(!n.includes("hetznerToken"));
    assert.ok(!n.includes("tailscaleOAuthClientId"));
    assert.ok(n.includes("hostSshPrivateKey"));
  });

  it("the manifest adds env.secrets by exact name, and the GitHub App pair when access.github.org is set", () => {
    const m = {
      ...MANIFEST,
      env: { ...MANIFEST.env, secrets: ["APP_KEY"] },
      access: { ...MANIFEST.access, github: { org: "acme" } },
    };
    const n = names(HOST, m);
    assert.deepEqual(
      ["APP_KEY", "gatewayAppId", "gatewayAppPrivateKey"].filter(
        (x) => !n.includes(x),
      ),
      [],
    );
  });

  it("access.github.users needs no GitHub App", () => {
    const m = {
      ...MANIFEST,
      access: { ...MANIFEST.access, github: { users: ["octocat"] } },
    };
    assert.ok(!names(HOST, m).includes("gatewayAppPrivateKey"));
  });

  it("every entry says WHY (an unexplained key is a list nobody reads)", () => {
    for (const s of requiredSecrets(HostSpecSchema.parse(HOST), MANIFEST)) {
      assert.ok(s.why.length > 10);
      assert.ok(["host", "manifest"].includes(s.from));
    }
  });

  it("never carries the two guards that belong to one app's repository", () => {
    // `assertDevHostBucketIsScoped` and `assertDevHostAppSubdomain` stay in
    // that app's repository; the factory has neither a delete hook nor an app site.
    const src = fs.readFileSync(
      path.join(import.meta.dirname, "..", "src", "schema", "preflight.ts"),
      "utf8",
    );
    assert.doesNotMatch(src, /export function assertDevHost/);
    assert.doesNotMatch(src, /-dev-host"/);
  });
});
