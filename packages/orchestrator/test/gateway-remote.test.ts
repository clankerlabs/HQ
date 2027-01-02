/**
 * `gateway.remote`: a host whose gateway runs on ANOTHER host of the fleet
 * (the gateway is reached over its public name). It runs no gateway, holds no
 * sign-in credential and publishes no record for the gateway's name; it keeps
 * the pod gate and the sign-in callback, both pointed at the gateway's public
 * name.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import YAML from "yaml";
import { renderConverge } from "../src/host/converge.ts";
import { readHostFiles } from "../src/host/files.ts";
import { renderRemoteGatewayRoute } from "../src/host/gateway.ts";
import { dnsProvider } from "../src/providers/dns/index.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { requiredSecrets } from "../src/schema/preflight.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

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
    assert.equal(doc.http.routers, undefined);
    assert.equal(
      doc.http.middlewares["pod-auth"]!.forwardAuth.address,
      `https://${host}/auth/verify`,
    );
    assert.ok(!route.includes("GATEWAY_HOST"), route);
  });

  it("sends the sign-in callback to the gateway's own name, the pod's name travelling in X-Forwarded-Host", () => {
    const svc = doc.http.services["gateway-svc"]!.loadBalancer;
    assert.equal(svc.passHostHeader, false);
    assert.deepEqual(svc.servers, [{ url: `https://${host}` }]);
  });

  it("is refused for a spec that is not remote", () => {
    const local = HostSpecSchema.parse(BASE);
    assert.throws(
      () => renderRemoteGatewayRoute(local, FILES.gatewayRemoteRoute),
      { message: /no `gateway.remote`/ },
    );
  });
});

describe("converge on a host with a remote gateway", () => {
  const script = renderConverge({ spec: remote(), ...FILES, tunnelToken: "t" });

  it("removes any gateway that ran here, writes only the route, and keeps the data volume", () => {
    assert.ok(script.includes("gateway: runs on another host"), script);
    assert.ok(
      script.includes(
        "docker rm -f gateway tools tools-door check-cache >/dev/null 2>&1 || true",
      ),
      script,
    );
    assert.ok(script.includes('cat > "$DIR/dynamic/gateway.yml.next"'), script);
    assert.ok(
      script.includes(
        "https://" + (BASE.gateway as { host: string }).host + "/auth/verify",
      ),
      script,
    );
    assert.ok(!script.includes("gateway-secrets/"), script);
    assert.ok(!script.includes("docker compose -p gateway"), script);
    assert.doesNotMatch(script, /^docker volume rm/m);
  });

  it("is valid shell", () => {
    const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    assert.equal(r.stderr, "");
    assert.equal(r.status, 0);
  });

  it("refuses a gateway env: a remote host has none to run", () => {
    assert.throws(
      () =>
        renderConverge({
          spec: remote(),
          ...FILES,
          tunnelToken: "t",
          gatewayEnv: { GATEWAY_PUBLIC_ORIGIN: "https://x.example.com" },
        }),
      { message: /runs no gateway/ },
    );
  });
});

describe("what a remote host reads and writes", () => {
  it("only the App and the broker secret are required: not the sign-in client, not the connect key", () => {
    const names = requiredSecrets(remote()).map((r) => r.name);
    assert.deepEqual(
      ["gatewayAppId", "gatewayAppPrivateKey"].filter(
        (x) => !names.includes(x),
      ),
      [],
    );
    assert.deepEqual(
      requiredSecrets(remote()).filter((r) =>
        /^gateway.*(ClientId|ClientSecret|ConnectKey)/i.test(r.name),
      ),
      [],
    );
    const full = requiredSecrets(HostSpecSchema.parse(BASE)).map((r) => r.name);
    assert.ok(full.length > names.length);
  });

  it("publishes no record for the gateway's name: its owner does", () => {
    assert.equal(dnsProvider(remote()).protectsHostRecords(remote()), false);
    assert.equal(
      dnsProvider(HostSpecSchema.parse(BASE)).protectsHostRecords(
        HostSpecSchema.parse(BASE),
      ),
      true,
    );
  });

  it("cannot also serve the web app", () => {
    assert.throws(() => remote({ app: { serve: "host" } }), {
      message: /cannot be both/,
    });
  });
});
