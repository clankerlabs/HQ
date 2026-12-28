/**
 * `gateway.remote`: a host whose gateway runs on ANOTHER host of the fleet
 * (the gateway is reached over its public name). It runs no gateway, holds no
 * sign-in credential and publishes no record for the gateway's name; it keeps
 * the pod gate and the sign-in callback, both pointed at the gateway's public
 * name.
 */
import { describe, it, expect } from "@jest/globals";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import YAML from "yaml";
import { renderConverge } from "../src/host/converge.js";
import { readHostFiles } from "../src/host/files.js";
import { renderRemoteGatewayRoute } from "../src/host/gateway.js";
import { dnsProvider } from "../src/providers/dns/index.js";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.js";
import { requiredSecrets } from "../src/schema/preflight.js";
import { REPO_ROOT } from "./helpers/specs.js";

const BASE = YAML.parse(
  fs.readFileSync(
    path.join(REPO_ROOT, "examples", ".hq", "hosts", "acme.yml"),
    "utf8",
  ),
) as Record<string, unknown>;
const FILES = readHostFiles(REPO_ROOT);

function remote(over: Record<string, unknown> = {}): HostSpec {
  return HostSpecSchema.parse({
    ...BASE,
    gateway: {
      ...(BASE.gateway as Record<string, unknown>),
      remote: true,
      ...over,
    },
  });
}

describe("the route file of a host with a remote gateway", () => {
  const route = renderRemoteGatewayRoute(remote(), FILES.gatewayRemoteRoute);
  const doc = YAML.parse(route) as {
    http: {
      routers?: unknown;
      middlewares: Record<string, { forwardAuth: Record<string, unknown> }>;
      services: Record<
        string,
        {
          loadBalancer: { passHostHeader: boolean; servers: { url: string }[] };
        }
      >;
    };
  };
  const host = (BASE.gateway as { host: string }).host;

  it("asks the gateway's public name for every pod request, and answers no gateway name itself", () => {
    expect(doc.http.routers).toBeUndefined();
    expect(doc.http.middlewares["pod-auth"]!.forwardAuth.address).toBe(
      `https://${host}/auth/verify`,
    );
    expect(route).not.toContain("GATEWAY_HOST");
  });

  it("sends the sign-in callback to the gateway's own name, the pod's name travelling in X-Forwarded-Host", () => {
    const svc = doc.http.services["gateway-svc"]!.loadBalancer;
    expect(svc.passHostHeader).toBe(false);
    expect(svc.servers).toEqual([{ url: `https://${host}` }]);
  });

  it("is refused for a spec that is not remote", () => {
    const local = HostSpecSchema.parse(BASE);
    expect(() =>
      renderRemoteGatewayRoute(local, FILES.gatewayRemoteRoute),
    ).toThrow(/no `gateway.remote`/);
  });
});

describe("converge on a host with a remote gateway", () => {
  const script = renderConverge({ spec: remote(), ...FILES, tunnelToken: "t" });

  it("removes any gateway that ran here, writes only the route, and keeps the data volume", () => {
    expect(script).toContain("gateway: runs on another host");
    expect(script).toContain(
      "docker rm -f gateway tools tools-door >/dev/null 2>&1 || true",
    );
    expect(script).toContain('cat > "$DIR/dynamic/gateway.yml.next"');
    expect(script).toContain(
      "https://" + (BASE.gateway as { host: string }).host + "/auth/verify",
    );
    expect(script).not.toContain("gateway-secrets/");
    expect(script).not.toContain("docker compose -p gateway");
    expect(script).not.toMatch(/^docker volume rm/m);
  });

  it("is valid shell", () => {
    const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("refuses a gateway env: a remote host has none to run", () => {
    expect(() =>
      renderConverge({
        spec: remote(),
        ...FILES,
        tunnelToken: "t",
        gatewayEnv: { GATEWAY_PUBLIC_ORIGIN: "https://x.example.com" },
      }),
    ).toThrow(/runs no gateway/);
  });
});

describe("what a remote host reads and writes", () => {
  it("only the App and the broker secret are required: not the sign-in client, not the connect key", () => {
    const names = requiredSecrets(remote()).map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining(["gatewayAppId", "gatewayAppPrivateKey"]),
    );
    expect(
      requiredSecrets(remote()).filter((r) =>
        /^gateway.*(ClientId|ClientSecret|ConnectKey)/i.test(r.name),
      ),
    ).toEqual([]);
    const full = requiredSecrets(HostSpecSchema.parse(BASE)).map((r) => r.name);
    expect(full.length).toBeGreaterThan(names.length);
  });

  it("publishes no record for the gateway's name: its owner does", () => {
    expect(dnsProvider(remote()).protectsHostRecords(remote())).toBe(false);
    expect(
      dnsProvider(HostSpecSchema.parse(BASE)).protectsHostRecords(
        HostSpecSchema.parse(BASE),
      ),
    ).toBe(true);
  });

  it("cannot also serve the web app", () => {
    expect(() => remote({ app: { serve: "host" } })).toThrow(/cannot be both/);
  });
});
