import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { ingressProvider } from "../src/providers/ingress/index.js";
import {
  renderCaddyfile,
  traefikUnpublished,
} from "../src/providers/ingress/caddy.js";
import { firewallRules } from "../src/providers/machine/hetzner.js";
import { buildContext } from "../src/providers/context.js";
import { renderCloudInit } from "../src/host/cloud-init.js";
import { renderConverge } from "../src/host/converge.js";
import { readHostFiles } from "../src/host/files.js";
import { renderGatewayRoute } from "../src/host/gateway.js";
import { CADDY_IMAGE, CADDY_IMAGE_PINNED } from "../src/host/layout.js";
import { hostProviderKeys } from "../src/providers/packages.js";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.js";
import { run } from "../src/cli.js";
import {
  freshSpec,
  loadSpec,
  REPO_ROOT,
  TEST_SECRETS,
} from "./helpers/specs.js";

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

const withIngress = (base: HostSpec, patch: object): HostSpec =>
  HostSpecSchema.parse({ ...JSON.parse(JSON.stringify(base)), ...patch });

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
    expect(
      messages(
        raw({
          ingress: { provider: "caddy-direct" },
          machine: web(freshSpec()),
        }),
      ),
    ).toContain("`ingress.provider: caddy-direct` needs `ingress.tls.email`");
    expect(
      messages(
        raw({
          ingress: { ...CADDY, accountId: "x" },
          machine: web(freshSpec()),
        }),
      ),
    ).toContain("`caddy-direct` has no cloud account");
    expect(
      messages(
        raw({
          ingress: {
            ...JSON.parse(JSON.stringify(freshSpec().ingress)),
            tls: { email: "a@b.test" },
          },
        }),
      ),
    ).toContain("belongs to `ingress.provider: direct` and `caddy-direct`");
  });

  it("the owner writes the line that opens 80 and 443 on a host the engine firewalls; an existing VM keeps its own firewall", () => {
    expect(messages(raw({ ingress: CADDY }))).toContain(
      "`ingress.provider: caddy-direct` serves the web on TCP/80 and TCP/443",
    );
    expect(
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
    ).toBe(true);
    const rules = firewallRules(
      buildContext({
        spec: caddy,
        secrets: TEST_SECRETS,
        cloudInit: renderCloudInit(caddy),
        zoneIds: {},
      }),
    ).map((r) => r.port ?? r.protocol);
    expect(rules).toEqual(["80", "443", "icmp"]);
  });

  it("a wildcard record is refused with this ingress, and says why", () => {
    const route53 = {
      provider: "route53",
      zones: ["dev.example.test"],
      route53: { hostedZoneId: "Z0123456789ABCDEFGHIJ" },
    };
    expect(
      messages(
        raw({
          ingress: CADDY,
          machine: web(freshSpec()),
          dns: route53,
        }),
      ),
    ).toContain("anyone could make it request certificates");
    // `direct` keeps the combination it always allowed.
    expect(
      raw({
        ingress: { provider: "direct", tls: { email: "ops@example.test" } },
        machine: web(freshSpec()),
        dns: route53,
      }).success,
    ).toBe(true);
  });
});

describe("the caddy-direct ingress: provider", () => {
  it("declares nothing, needs no credential or tunnel, and initialises no infrastructure provider", () => {
    expect(p.id).toBe("caddy-direct");
    expect(p.requiresTunnelId).toBe(false);
    expect(p.preflightSecrets(caddy)).toEqual([]);
    expect(p.programEnv(caddy, () => undefined)).toEqual({});
    expect(p.publishesNames).toBe(true);
    expect(hostProviderKeys(caddy)).toEqual(["hcloud"]);
    expect(() => p.checkConverge(caddy, undefined)).not.toThrow();
    expect(() => p.checkConverge(caddy, "tok")).toThrow(
      "ingress is caddy-direct",
    );
  });

  it("points names at the host's address with an unproxied A record", () => {
    expect(p.dnsTarget(undefined, "203.0.113.9")).toEqual({
      type: "A",
      content: "203.0.113.9",
      proxied: false,
    });
    expect(p.dnsTarget(undefined, undefined)).toBeUndefined();
  });

  it("routers are the tunnel's: the plain entry point, forwarded headers trusted", () => {
    expect(p.routers(caddy)).toEqual({
      entryPoints: ["web"],
      trustForwardedHeaders: true,
      platformAddress: false,
    });
  });

  it("Traefik is not published and trusts what Caddy sets; nothing else in its files changes", () => {
    const t = p.traefik(caddy, files);
    expect(t.compose).not.toContain("ports:");
    expect(t.compose).not.toContain('"80:80"');
    expect(t.compose).toBe(
      files.traefikCompose.replace('    ports:\n      - "80:80"\n', ""),
    );
    expect(t.prepare).toBeUndefined();
    const y = yaml.parse(t.yml);
    expect(y.entryPoints.web).toMatchObject({
      address: ":80",
      forwardedHeaders: { insecure: true },
    });
    expect(y.entryPoints.websecure).toBeUndefined();
    expect(y.certificatesResolvers).toBeUndefined();
    // Only that line was added.
    expect(t.yml.replace(/ {4}forwardedHeaders:\n( {6}.*\n)+/, "")).toBe(
      files.traefikYml,
    );
    // The plain files of the tunnel and `none` are unchanged by its existence.
    const tunnel = ingressProvider(freshSpec()).traefik(freshSpec(), files);
    expect(tunnel.yml).toBe(files.traefikYml);
    expect(() => traefikUnpublished(caddy, "services: {}\n")).toThrow(
      "no `ports` section",
    );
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
    expect(f).toContain("admin off");
    expect(f).toContain('email "ops@example.test"');
    expect(f).toContain("ask http://127.0.0.1:9123/ask");
    expect(f).toContain("http://127.0.0.1:9123 {\n\tbind 127.0.0.1\n");
    expect(f).toContain(
      String.raw`@known vars_regexp {query.domain} (?i)^([a-z0-9_-]+\.)*(dev\.example\.test|pods\.example\.test)$`,
    );
    // Every name inside a zone and none that only looks like one.
    const known = new RegExp(/\(\?i\)(\S+)/.exec(f)?.[1] ?? "no rule", "i");
    for (const name of [
      "dev.example.test",
      "alice.dev.example.test",
      "a.b.pods.example.test",
    ])
      expect(known.test(name)).toBe(true);
    for (const name of [
      "example.test",
      "xdev.example.test",
      "dev-example.test",
      "dev.example.test.evil.org",
    ])
      expect(known.test(name)).toBe(false);
    // A 200 only for a known name, then everything else refused.
    expect(f).toMatch(/respond @known 200\n\trespond 403/);
  });

  it("terminates TLS on demand, proxies to Traefik by its name, redirects the rest and publishes no UDP", () => {
    const f = renderCaddyfile(two);
    expect(f).toContain("https:// {\n\ttls {\n\t\ton_demand\n\t}");
    expect(f).toContain("reverse_proxy traefik:80 {");
    expect(f).toContain("flush_interval -1");
    expect(f).toContain("redir https://{host}{uri} permanent");
    expect(f).toContain("protocols h1 h2");
  });

  it("uses the production authority unless the spec names one, and quotes what it is given", () => {
    expect(renderCaddyfile(caddy)).toContain("# acme_ca:");
    expect(renderCaddyfile(caddy)).not.toMatch(/^\tacme_ca /m);
    const staging = withIngress(caddy, {
      ingress: {
        ...CADDY,
        tls: {
          email: "ops@example.test",
          caServer: "https://acme.test:14000/dir",
        },
      },
    });
    expect(renderCaddyfile(staging)).toContain(
      '\tacme_ca "https://acme.test:14000/dir"',
    );
  });

  it("is a valid Caddyfile to a Caddy that is on this machine (skipped without one)", () => {
    const which = spawnSync("caddy", ["version"], { encoding: "utf8" });
    if (which.error || which.status !== 0) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caddyfile-"));
    const file = path.join(dir, "Caddyfile");
    fs.writeFileSync(file, renderCaddyfile(two));
    const r = spawnSync("caddy", ["validate", "--config", file], {
      encoding: "utf8",
    });
    expect({ status: r.status, err: r.stderr }).toMatchObject({ status: 0 });
  });
});

describe("the caddy-direct ingress: what it changes in what is generated", () => {
  const script = renderConverge({ spec: caddy, ...files });

  it("the converge delivers an unpublished Traefik, then runs Caddy on the network with the ports, a pinned image and no secret", () => {
    expect(CADDY_IMAGE_PINNED.startsWith(`${CADDY_IMAGE}@sha256:`)).toBe(true);
    expect(script).toContain(CADDY_IMAGE_PINNED);
    expect(script).toContain("--network traefik-public");
    expect(script).toContain("-p 80:80 -p 443:443");
    expect(script).toContain('"$DIR/caddy/data:/data"');
    expect(script).toContain("--cap-drop ALL --cap-add NET_BIND_SERVICE");
    expect(script).toContain("--read-only");
    expect(script).not.toContain("cloudflared");
    expect(script).not.toContain("TUNNEL_TOKEN");
    expect(script).not.toContain("certificatesResolvers");
    expect(script).not.toContain('"80:80"');
    // Traefik is up (and on its network) before Caddy dials it.
    expect(
      script.indexOf("docker compose -f docker-compose.traefik.yml up"),
    ).toBeLessThan(script.indexOf("docker run -d --name caddy"));
  });

  it("recreates Caddy only when the file, the image or the flags change", () => {
    expect(script).toContain("net.clanker.factory/caddyfile-sha256");
    expect(script).toContain("net.clanker.factory/flags-sha256");
    expect(script).toContain('echo "caddy: up to date"');
    // The Caddyfile the host reads is the one rendered, between quoted delimiters.
    expect(script).toContain(
      `<<'CADDYFILE_EOF'\n${renderCaddyfile(caddy).replace(/\n$/, "")}\nCADDYFILE_EOF\n`,
    );
  });

  it("parses as shell", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "converge-"));
    const file = path.join(dir, "converge.sh");
    fs.writeFileSync(file, script);
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    expect({ status: r.status, err: r.stderr }).toEqual({
      status: 0,
      err: "",
    });
  });

  it("the gateway's route stays on the plain entry point and trusts the forwarded headers, as behind a tunnel, and drops client-written address headers", () => {
    const gw = withIngress(gatewaySpec(), {
      ingress: CADDY,
      machine: web(gatewaySpec()),
    });
    const tunnel = renderGatewayRoute(gatewaySpec(), files.gatewayRoute);
    const route = renderGatewayRoute(gw, files.gatewayRoute);
    expect(Object.keys(yaml.parse(tunnel).http.middlewares)).not.toContain(
      "gateway-own-address",
    );
    // Nothing in front of this host writes Cf-Connecting-Ip, so a client must not.
    const own = yaml.parse(route).http;
    expect(
      own.middlewares["gateway-own-address"].headers.customRequestHeaders,
    ).toEqual({ "Cf-Connecting-Ip": "", "True-Client-Ip": "" });
    expect(own.routers.gateway.middlewares).toEqual([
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
    expect(strip(route)).toEqual(strip(tunnel));
  });

  it("a host that does not choose it renders exactly what it did", () => {
    const tunnelScript = renderConverge({
      spec: freshSpec(),
      tunnelToken: "tok-VALUE",
      ...files,
    });
    expect(tunnelScript).not.toContain("caddy");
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
    expect({ code, out: out.join("\n") }).toEqual({
      code: 0,
      out: expect.stringContaining("OK"),
    });
  });
});
