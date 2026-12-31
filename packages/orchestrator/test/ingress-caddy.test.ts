import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { ingressProvider } from "../src/providers/ingress/index.ts";
import {
  renderCaddyfile,
  traefikUnpublished,
} from "../src/providers/ingress/caddy.ts";
import { firewallRules } from "../src/providers/machine/hetzner.ts";
import { buildContext } from "../src/providers/context.ts";
import { renderCloudInit } from "../src/host/cloud-init.ts";
import { renderConverge } from "../src/host/converge.ts";
import { readHostFiles } from "../src/host/files.ts";
import { renderGatewayRoute } from "../src/host/gateway.ts";
import { CADDY_IMAGE, CADDY_IMAGE_PINNED } from "../src/host/layout.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { run } from "../src/cli.ts";
import {
  freshSpec,
  loadSpec,
  REPO_ROOT,
  TEST_SECRETS,
  withIngress,
} from "./helpers/specs.ts";

/**
 * `ingress.provider: caddy-direct` — the host terminates TLS itself with Caddy
 * in front of Traefik. What is proven here is what a test can prove: the spec
 * validates, the files render, the converge script parses, and the generated
 * Caddyfile says what the design says. A real Caddy obtaining a real certificate
 * is not here: only a real host can prove it.
 */
/** A host with a gateway: the example every copy carries. */
const gatewaySpec = (): HostSpec =>
  loadSpec(path.join(REPO_ROOT, "examples", ".hq", "hosts", "acme.yml"));

const CADDY = {
  provider: "caddy-direct",
  tls: { email: "ops@example.test" },
};
const web = (base: HostSpec) => ({
  ...JSON.parse(JSON.stringify(base.machine)),
  firewall: { web: true, mosh: false },
});
const caddy = withIngress(freshSpec(), {
  ingress: CADDY,
  machine: web(freshSpec()),
});
const files = readHostFiles(REPO_ROOT);
const p = ingressProvider(caddy);

describe("the caddy-direct ingress: schema", () => {
  const raw = (patch: object) =>
    HostSpecSchema.safeParse({
      ...JSON.parse(JSON.stringify(freshSpec())),
      ...patch,
    });
  const messages = (r: ReturnType<typeof raw>) =>
    r.success ? "" : r.error.issues.map((i) => i.message).join("\n");

  it("needs the ACME contact; refuses an account; the tls block is not for other providers", () => {
    assert.ok(
      messages(
        raw({
          ingress: { provider: "caddy-direct" },
          machine: web(freshSpec()),
        }),
      ).includes("`ingress.provider: caddy-direct` needs `ingress.tls.email`"),
    );
    assert.ok(
      messages(
        raw({
          ingress: { ...CADDY, accountId: "x" },
          machine: web(freshSpec()),
        }),
      ).includes("`caddy-direct` has no cloud account"),
    );
    assert.ok(
      messages(
        raw({
          ingress: {
            ...JSON.parse(JSON.stringify(freshSpec().ingress)),
            tls: { email: "a@b.test" },
          },
        }),
      ).includes("belongs to `ingress.provider: direct` and `caddy-direct`"),
    );
  });

  it("the owner writes the line that opens 80 and 443 on a host the engine firewalls; an existing VM keeps its own firewall", () => {
    assert.ok(
      messages(raw({ ingress: CADDY })).includes(
        "`ingress.provider: caddy-direct` serves the web on TCP/80 and TCP/443",
      ),
    );
    assert.equal(
      HostSpecSchema.safeParse({
        ...JSON.parse(JSON.stringify(freshSpec())),
        ingress: CADDY,
        machine: { provider: "existing" },
        runtime: "compose",
        transport: {
          provider: "ssh",
          ssh: { address: "198.51.100.7", user: "ubuntu" },
        },
      }).success,
      true,
    );
    const rules = firewallRules(
      buildContext({
        spec: caddy,
        secrets: TEST_SECRETS,
        cloudInit: renderCloudInit(caddy),
        zoneIds: {},
      }),
    ).map((r) => r.port ?? r.protocol);
    assert.deepEqual(rules, ["80", "443", "icmp"]);
  });

  it("a wildcard record is refused with this ingress, and says why", () => {
    const route53 = {
      provider: "route53",
      zones: ["dev.example.test"],
      route53: { hostedZoneId: "Z0123456789ABCDEFGHIJ" },
    };
    assert.ok(
      messages(
        raw({
          ingress: CADDY,
          machine: web(freshSpec()),
          dns: route53,
        }),
      ).includes("anyone could make it request certificates"),
    );
    // `direct` keeps the combination it always allowed.
    assert.equal(
      raw({
        ingress: { provider: "direct", tls: { email: "ops@example.test" } },
        machine: web(freshSpec()),
        dns: route53,
      }).success,
      true,
    );
  });
});

describe("the caddy-direct ingress: provider", () => {
  it("declares nothing, needs no credential or tunnel, and initialises no infrastructure provider", () => {
    assert.equal(p.id, "caddy-direct");
    assert.equal(p.requiresTunnelId, false);
    assert.deepEqual(p.preflightSecrets(caddy), []);
    assert.deepEqual(
      p.programEnv(caddy, () => undefined),
      {},
    );
    assert.equal(p.publishesNames, true);
    assert.doesNotThrow(() => p.checkConverge(caddy, undefined));
    assert.throws(() => p.checkConverge(caddy, "tok"), {
      message: /ingress is caddy-direct/,
    });
  });

  it("points names at the host's address with an unproxied A record", () => {
    assert.deepEqual(p.dnsTarget(undefined, "203.0.113.9"), {
      type: "A",
      content: "203.0.113.9",
      proxied: false,
    });
    assert.equal(p.dnsTarget(undefined, undefined), undefined);
  });

  it("routers are the tunnel's: the plain entry point, forwarded headers trusted", () => {
    assert.deepEqual(p.routers(caddy), {
      entryPoints: ["web"],
      trustForwardedHeaders: true,
      platformAddress: false,
    });
  });

  it("Traefik is not published and trusts what Caddy sets; nothing else in its files changes", () => {
    const t = p.traefik(caddy, files);
    assert.ok(!t.compose.includes("ports:"), t.compose);
    assert.ok(!t.compose.includes('"80:80"'), t.compose);
    assert.equal(
      t.compose,
      files.traefikCompose.replace('    ports:\n      - "80:80"\n', ""),
    );
    assert.equal(t.prepare, undefined);
    const y = yaml.parse(t.yml);
    assertParts(y.entryPoints.web, {
      address: ":80",
      forwardedHeaders: { insecure: true },
    });
    assert.equal(y.entryPoints.websecure, undefined);
    assert.equal(y.certificatesResolvers, undefined);
    // Only that line was added.
    assert.equal(
      t.yml.replace(/ {4}forwardedHeaders:\n( {6}.*\n)+/, ""),
      files.traefikYml,
    );
    // The plain files of the tunnel and `none` are unchanged by its existence.
    const tunnel = ingressProvider(freshSpec()).traefik(freshSpec(), files);
    assert.equal(tunnel.yml, files.traefikYml);
    assert.throws(() => traefikUnpublished(caddy, "services: {}\n"), {
      message: /no `ports` section/,
    });
  });
});

describe("the Caddyfile", () => {
  const two = withIngress(caddy, {
    dns: {
      provider: "manual",
      zones: ["dev.example.test", "pods.example.test"],
    },
  });

  it("answers `ask` for the host's zones and nothing else, on the container's own loopback", () => {
    const f = renderCaddyfile(two);
    assert.ok(f.includes("admin off"), f);
    assert.ok(f.includes('email "ops@example.test"'), f);
    assert.ok(f.includes("ask http://127.0.0.1:9123/ask"), f);
    assert.ok(f.includes("http://127.0.0.1:9123 {\n\tbind 127.0.0.1\n"), f);
    assert.ok(
      f.includes(
        String.raw`@known vars_regexp {query.domain} (?i)^([a-z0-9_-]+\.)*(dev\.example\.test|pods\.example\.test)$`,
      ),
      f,
    );
    // Every name inside a zone and none that only looks like one.
    const known = new RegExp(/\(\?i\)(\S+)/.exec(f)?.[1] ?? "no rule", "i");
    for (const name of [
      "dev.example.test",
      "alice.dev.example.test",
      "a.b.pods.example.test",
    ])
      assert.equal(known.test(name), true);
    for (const name of [
      "example.test",
      "xdev.example.test",
      "dev-example.test",
      "dev.example.test.evil.org",
    ])
      assert.equal(known.test(name), false);
    // A 200 only for a known name, then everything else refused.
    assert.match(f, /respond @known 200\n\trespond 403/);
  });

  it("terminates TLS on demand, proxies to Traefik by its name, redirects the rest and publishes no UDP", () => {
    const f = renderCaddyfile(two);
    assert.ok(f.includes("https:// {\n\ttls {\n\t\ton_demand\n\t}"), f);
    assert.ok(f.includes("reverse_proxy traefik:80 {"), f);
    assert.ok(f.includes("flush_interval -1"), f);
    assert.ok(f.includes("redir https://{host}{uri} permanent"), f);
    assert.ok(f.includes("protocols h1 h2"), f);
  });

  it("uses the production authority unless the spec names one, and quotes what it is given", () => {
    assert.ok(renderCaddyfile(caddy).includes("# acme_ca:"));
    assert.doesNotMatch(renderCaddyfile(caddy), /^\tacme_ca /m);
    const staging = withIngress(caddy, {
      ingress: {
        ...CADDY,
        tls: {
          email: "ops@example.test",
          caServer: "https://acme.test:14000/dir",
        },
      },
    });
    assert.ok(
      renderCaddyfile(staging).includes(
        '\tacme_ca "https://acme.test:14000/dir"',
      ),
    );
  });

  it("is a valid Caddyfile to a Caddy that is on this machine (skipped without one)", () => {
    const which = spawnSync("caddy", ["version"], { encoding: "utf8" });
    if (which.error || which.status !== 0) return;
    const dir = tempDir("caddyfile-");
    const file = path.join(dir, "Caddyfile");
    fs.writeFileSync(file, renderCaddyfile(two));
    const r = spawnSync("caddy", ["validate", "--config", file], {
      encoding: "utf8",
    });
    assertParts({ status: r.status, err: r.stderr }, { status: 0 });
  });
});

describe("the caddy-direct ingress: what it changes in what is generated", () => {
  const script = renderConverge({ spec: caddy, ...files });

  it("the converge delivers an unpublished Traefik, then runs Caddy on the network with the ports, a pinned image and no secret", () => {
    assert.equal(CADDY_IMAGE_PINNED.startsWith(`${CADDY_IMAGE}@sha256:`), true);
    assert.ok(script.includes(CADDY_IMAGE_PINNED), script);
    assert.ok(script.includes("--network traefik-public"), script);
    assert.ok(script.includes("-p 80:80 -p 443:443"), script);
    assert.ok(script.includes('"$DIR/caddy/data:/data"'), script);
    assert.ok(
      script.includes("--cap-drop ALL --cap-add NET_BIND_SERVICE"),
      script,
    );
    assert.ok(script.includes("--read-only"), script);
    assert.ok(!script.includes("cloudflared"), script);
    assert.ok(!script.includes("TUNNEL_TOKEN"), script);
    assert.ok(!script.includes("certificatesResolvers"), script);
    assert.ok(!script.includes('"80:80"'), script);
    // Traefik is up (and on its network) before Caddy dials it.
    assert.ok(
      script.indexOf("docker compose -f docker-compose.traefik.yml up") <
        script.indexOf("docker run -d --name caddy"),
    );
  });

  it("recreates Caddy only when the file, the image or the flags change", () => {
    assert.ok(script.includes("net.clanker.factory/caddyfile-sha256"), script);
    assert.ok(script.includes("net.clanker.factory/flags-sha256"), script);
    assert.ok(script.includes('echo "caddy: up to date"'), script);
    // The Caddyfile the host reads is the one rendered, between quoted delimiters.
    assert.ok(
      script.includes(
        `<<'CADDYFILE_EOF'\n${renderCaddyfile(caddy).replace(/\n$/, "")}\nCADDYFILE_EOF\n`,
      ),
      script,
    );
  });

  it("parses as shell", () => {
    const dir = tempDir("converge-");
    const file = path.join(dir, "converge.sh");
    fs.writeFileSync(file, script);
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    assert.deepEqual(
      { status: r.status, err: r.stderr },
      {
        status: 0,
        err: "",
      },
    );
  });

  it("the gateway's route stays on the plain entry point and trusts the forwarded headers, as behind a tunnel, and drops client-written address headers", () => {
    const gw = withIngress(gatewaySpec(), {
      ingress: CADDY,
      machine: web(gatewaySpec()),
    });
    const tunnel = renderGatewayRoute(gatewaySpec(), files.gatewayRoute);
    const route = renderGatewayRoute(gw, files.gatewayRoute);
    assert.ok(
      !Object.keys(yaml.parse(tunnel).http.middlewares).includes(
        "gateway-own-address",
      ),
    );
    // Nothing in front of this host writes Cf-Connecting-Ip, so a client must not.
    const own = yaml.parse(route).http;
    assert.deepEqual(
      own.middlewares["gateway-own-address"].headers.customRequestHeaders,
      { "Cf-Connecting-Ip": "", "True-Client-Ip": "" },
    );
    assert.deepEqual(own.routers.gateway.middlewares, [
      "gateway-hsts",
      "gateway-own-address",
    ]);
    // Everything else is what the tunnel host renders.
    const strip = (r: string) => {
      const d = yaml.parse(r);
      delete d.http.middlewares["gateway-own-address"];
      d.http.routers.gateway.middlewares =
        d.http.routers.gateway.middlewares.filter(
          (m: string) => m !== "gateway-own-address",
        );
      return d;
    };
    assert.deepEqual(strip(route), strip(tunnel));
  });

  it("a host that does not choose it renders exactly what it did", () => {
    const tunnelScript = renderConverge({
      spec: freshSpec(),
      tunnelToken: "tok-VALUE",
      ...files,
    });
    assert.ok(!tunnelScript.includes("caddy"), tunnelScript);
  });
});

describe("`orchestrator validate`", () => {
  it("accepts the example host", async () => {
    const out: string[] = [];
    const code = await run(
      [
        "validate",
        path.join(REPO_ROOT, "examples", ".hq", "factory.yml"),
        "--host",
        path.join(REPO_ROOT, "examples", ".hq", "hosts", "caddy-direct.yml"),
        "--offline",
      ],
      { out: (s) => out.push(s), err: (s) => out.push(s), env: {} },
    );
    assert.equal(code, 0);
    assert.ok(out.join("\n").includes("OK"), out.join("\n"));
  });
});
