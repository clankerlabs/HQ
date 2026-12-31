import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { renderWritten } from "../src/init/render.ts";

import yaml from "yaml";
import { renderConverge } from "../src/host/converge.ts";
import { readHostFiles } from "../src/host/files.ts";
import { gatewayEnv, renderGatewayRoute } from "../src/host/gateway.ts";
import { engineFetch } from "../src/host/loopback-fetch.ts";
import { initHost } from "../src/init/init-host.ts";
import { ingressProvider } from "../src/providers/ingress/index.ts";
import {
  tailnetConverge,
  tailnetConvergeSecret,
  tailnetServeConfig,
} from "../src/providers/ingress/tailnet.ts";
import {
  engineGatewayOrigin,
  podGatewayOrigin,
} from "../src/container/front-network.ts";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.ts";
import { podGateDefaults } from "../src/schema/gateway-config.ts";
import { experimentalHostNotes } from "../src/validate/experimental.ts";
import {
  tailnetAppOrigin,
  tailnetDeviceName,
  tailnetGatewayHost,
} from "../src/schema/tailnet.ts";
import { fakeFetch, tailscaleOAuthRoute } from "./helpers/fake-fetch.ts";
import { REPO_ROOT, TEST_SECRETS } from "./helpers/specs.ts";
import { tempDir, assertParts } from "@clankerlabs/common/testing";

/**
 * `ingress.provider: tailnet`: the gateway and the app of a host that is this machine, on the owner's
 * tailnet, over HTTPS, as one device of their own. Everything up to the join is proved here; the join
 * itself needs a tailnet and a key (docs/hosts.md, "ingress").
 */
const DOMAIN = "tail1234.ts.net";
const NAME = `local-gateway.${DOMAIN}`;
const files = readHostFiles(REPO_ROOT);

const tailnetHost = (over: Record<string, unknown> = {}) =>
  HostSpecSchema.parse({
    id: "local",
    namePrefix: "local",
    machine: { provider: "existing" },
    runtime: "compose",
    transport: { provider: "local" },
    ingress: {
      provider: "tailnet",
      tailnet: { domain: DOMAIN, tag: "tag:dev-env" },
    },
    dns: { provider: "manual", zones: ["localhost"] },
    access: { provider: "none" },
    image: { namespace: "localhost/hq" },
    secrets: { provider: "orchestrator" },
    state: { backend: "file" },
    gateway: { host: NAME, imageTag: "v1.0.0", app: { serve: "host" } },
    ...over,
  } as HostSpecInput);

const refuses = (over: Record<string, unknown>) => {
  const r = HostSpecSchema.safeParse({
    ...yaml.parse(yaml.stringify(tailnetHost())),
    ...over,
  });
  assert.equal(r.success, false);
  return r.success ? "" : r.error.issues.map((i) => i.message).join("\n");
};

describe("the names", () => {
  it("derive from the host id and the tailnet, and the app is a second port of the same name", () => {
    const spec = tailnetHost();
    assert.equal(tailnetDeviceName(spec), "local-gateway");
    assert.equal(tailnetGatewayHost(spec), NAME);
    assert.equal(tailnetAppOrigin(NAME), `https://${NAME}:8443`);
    assertParts(podGateDefaults(spec), {
      zone: "localhost",
      appOrigin: `https://${NAME}:8443`,
    });
  });
});

describe("the host spec", () => {
  it("accepts a host that is this machine with its gateway on the tailnet", () => {
    assert.equal(tailnetHost().ingress.provider, "tailnet");
    assert.equal(
      tailnetHost().ingress.tailnet?.oauthFrom.clientId,
      "secret:tailscaleOAuthClientId",
    );
  });

  it("needs its tailnet block, and the block is for no other provider", () => {
    assert.match(
      refuses({ ingress: { provider: "tailnet" } }),
      /needs `ingress.tailnet`/,
    );
    assert.match(
      refuses({
        ingress: {
          provider: "none",
          tailnet: { domain: DOMAIN, tag: "tag:dev-env" },
        },
      }),
      /belongs to `ingress.provider: tailnet`/,
    );
  });

  it("takes only a tailnet's own DNS name and a tag", () => {
    assert.match(
      refuses({
        ingress: {
          provider: "tailnet",
          tailnet: { domain: "example.com", tag: "tag:dev-env" },
        },
      }),
      /tailnet's DNS name/,
    );
    assert.match(
      refuses({
        ingress: {
          provider: "tailnet",
          tailnet: { domain: DOMAIN, tag: "dev-env" },
        },
      }),
      /ACL tag/,
    );
  });

  it("is for a host that is this machine, with the gateway named after the device and the app served by the host", () => {
    assert.ok(
      refuses({
        transport: { provider: "ssh", ssh: { address: "203.0.113.5" } },
      }).length > 0,
    );
    assert.ok(
      refuses({
        gateway: {
          host: `other.${DOMAIN}`,
          imageTag: "v1.0.0",
          app: { serve: "host" },
        },
      }).includes(NAME),
    );
    assert.match(
      refuses({ gateway: { host: NAME, imageTag: "v1.0.0" } }),
      /app.serve/,
    );
    assert.match(refuses({ gateway: undefined }), /gateway/);
    assert.match(
      refuses({ dns: { provider: "manual", zones: ["acme.example"] } }),
      /localhost/,
    );
  });

  it("is labelled experimental where the host's notes are printed", () => {
    assert.match(experimentalHostNotes(tailnetHost()).join("\n"), /tailnet/);
  });
});

describe("the serve file", () => {
  it("serves the gateway on 443 and the app on 8443 over HTTPS, and never funnels", () => {
    const cfg = JSON.parse(tailnetServeConfig(tailnetHost())) as {
      TCP: Record<string, { HTTPS: boolean }>;
      Web: Record<string, { Handlers: Record<string, { Proxy: string }> }>;
    };
    assert.deepEqual(cfg.TCP, {
      "443": { HTTPS: true },
      "8443": { HTTPS: true },
    });
    assert.equal(
      cfg.Web["${TS_CERT_DOMAIN}:443"]!.Handlers["/"]!.Proxy,
      "http://gateway:8787",
    );
    assert.equal(
      cfg.Web["${TS_CERT_DOMAIN}:8443"]!.Handlers["/"]!.Proxy,
      "http://gateway:8788",
    );
    assert.doesNotMatch(tailnetServeConfig(tailnetHost()), /funnel/i);
  });
});

describe("the join key", () => {
  const secrets: Record<string, string> = {
    "secret:tailscaleOAuthClientId": "cid",
    "secret:tailscaleOAuthClientSecret": "csec",
  };
  const get = (ref: string) => secrets[ref];
  const devices = (names: string[]) => (c: { url: string }) =>
    c.url.endsWith("/tailnet/-/devices")
      ? { body: { devices: names.map((name) => ({ name })) } }
      : undefined;
  const keys = (c: { url: string }) =>
    c.url.endsWith("/tailnet/-/keys")
      ? { body: { key: "tskey-auth-NEW" } }
      : undefined;

  it("is minted, tagged and single use, only when the tailnet holds no such device", async () => {
    const { fetch, calls } = fakeFetch([
      tailscaleOAuthRoute({ clientId: "cid", clientSecret: "csec" }),
      devices([`other.${DOMAIN}`, `local.${DOMAIN}`]),
      keys,
    ]);
    assert.equal(
      await tailnetConvergeSecret(tailnetHost(), get, fetch),
      "tskey-auth-NEW",
    );
    const mint = calls.find((c) => c.url.endsWith("/tailnet/-/keys"))!;
    assert.deepEqual(JSON.parse(mint.body!).capabilities.devices.create, {
      reusable: false,
      ephemeral: false,
      preauthorized: true,
      tags: ["tag:dev-env"],
    });
  });

  it("is not minted when the device exists: it keeps its own state", async () => {
    const { fetch, calls } = fakeFetch([
      tailscaleOAuthRoute({ clientId: "cid", clientSecret: "csec" }),
      devices([`${NAME}.`]),
      keys,
    ]);
    assert.equal(
      await tailnetConvergeSecret(tailnetHost(), get, fetch),
      undefined,
    );
    assert.equal(
      calls.some((c) => c.url.endsWith("/tailnet/-/keys")),
      false,
    );
  });

  it("says which scope is missing when the tailnet refuses the client", async () => {
    const { fetch } = fakeFetch([
      tailscaleOAuthRoute({ clientId: "cid", clientSecret: "csec" }),
      (c) =>
        c.url.endsWith("/tailnet/-/devices")
          ? { status: 403, body: { message: "no" } }
          : undefined,
    ]);
    await assert.rejects(tailnetConvergeSecret(tailnetHost(), get, fetch), {
      message: /devices:core/,
    });
  });

  it("is asked for by the provider's preflight, and the host publishes no name", () => {
    const p = ingressProvider(tailnetHost());
    assert.equal(p.publishesNames, false);
    assert.equal(p.requiresTunnelId, false);
    assert.throws(() => p.checkConverge(tailnetHost(), ""));
    assert.equal(p.dnsTarget(undefined, "203.0.113.5"), undefined);
  });
});

describe("the converge script", () => {
  const script = tailnetConverge(tailnetHost(), "tskey-auth-SECRETKEY");
  const commandsOf = (t: string) =>
    t
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");

  it("is valid shell, with and without a key", () => {
    for (const s of [script, tailnetConverge(tailnetHost(), undefined)]) {
      const r = spawnSync("bash", ["-n"], { input: s, encoding: "utf8" });
      assert.equal(r.stderr, "");
      assert.equal(r.status, 0);
    }
  });

  it("publishes no port, is not privileged, drops every capability and has a read-only root", () => {
    const c = commandsOf(script);
    assert.doesNotMatch(
      c.slice(c.indexOf("docker run -d")),
      /\s-p\s|--publish|--privileged|--net(work)?[ =]host|--cap-add/,
    );
    assert.ok(c.includes("--network traefik-public"), c);
    assert.ok(c.includes("--cap-drop ALL"), c);
    assert.ok(c.includes("--read-only"), c);
    assert.match(c, /TS_USERSPACE=true/);
    assert.doesNotMatch(c, /funnel/i);
    assert.ok(c.includes("ghcr.io/tailscale/tailscale:v1.106.6@sha256:"), c);
  });

  it("puts the join key in a private file and never on a command line", () => {
    const lines = script.split("\n");
    const write = lines.find((l) => l.includes("tskey-auth-SECRETKEY"))!;
    assert.ok(write.includes("auth.env"), write);
    assert.equal(
      lines.filter((l) => l.includes("tskey-auth-SECRETKEY")).length,
      1,
    );
    assert.ok(
      script.indexOf("umask 077") < script.indexOf("tskey-auth-SECRETKEY"),
    );
    assert.ok(
      !tailnetConverge(tailnetHost(), undefined).includes("tskey-auth"),
    );
  });

  it("starts again from nothing with a key, and refuses a device it has no state for without one", () => {
    assert.ok(
      script.includes("docker volume rm -f tailnet-gateway-state"),
      script,
    );
    const without = tailnetConverge(tailnetHost(), undefined);
    assert.ok(!without.includes("docker volume rm"), without);
    assert.ok(
      without.includes(`delete ${NAME} in the tailnet's admin console`),
      without,
    );
  });

  it("checks the name and the certificates and says what to switch on", () => {
    assert.ok(script.includes(`"DNSName":"${NAME}."`), script);
    assert.ok(
      script.includes("HTTPS certificates on once in the tailnet's settings"),
      script,
    );
    assert.ok(script.includes('"BackendState":"Running"'), script);
  });

  it("has no backtick, dollar or parenthesis run as shell inside an error message", () => {
    for (const s of [script, tailnetConverge(tailnetHost(), undefined)])
      for (const line of s.split("\n").filter((l) => l.includes("::error::")))
        assert.doesNotMatch(
          line.replace(/\$\{TS_NAME:-an unknown name\}/, ""),
          /[`]|\$\(/,
        );
  });

  it("is part of the converge of the host, after traefik and before the pods, and installs nothing", () => {
    const spec = tailnetHost();
    const full = renderConverge({
      spec,
      ...files,
      gatewayEnv: gatewayEnv(
        spec,
        { ...TEST_SECRETS, gatewayBridgeSecret: "b".repeat(64) },
        ["acme/apps"],
      ),
    });
    const at = (s: string) => full.indexOf(s);
    assert.ok(at("tailnet-gateway") > at("docker-compose.traefik.yml"));
    for (const word of [
      "apt-get",
      "systemctl",
      "tailscale up",
      "tailscaled --",
    ])
      assert.ok(!commandsOf(full).includes(word));
    assert.equal(
      spawnSync("bash", ["-n"], { input: full, encoding: "utf8" }).status,
      0,
    );
  });
});

describe("the converge script, run against a docker that says what a tailnet says", () => {
  /** A `docker` that answers `inspect`, `exec` and `volume` from a state directory, and records every call. */
  function run(
    status: string,
    o: { key?: string; volume: boolean },
  ): { code: number | null; err: string; calls: string } {
    const dir = tempDir("tailnet-");
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/bash
echo "$*" >> "${dir}/calls"
case "$1" in
  volume) [ "$2" = inspect ] && { ${o.volume ? "exit 0" : "exit 1"}; }; exit 0 ;;
  inspect) exit 1 ;;
  exec) printf '%s' '${status}'; exit 0 ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(bin, "sleep"), "#!/bin/bash\nexit 0\n", {
      mode: 0o755,
    });
    const script = `DIR=${dir}/host\nmkdir -p "$DIR"\n${tailnetConverge(tailnetHost(), o.key)}`;
    const r = spawnSync("bash", ["-e"], {
      input: script,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    const calls = fs.existsSync(path.join(dir, "calls"))
      ? fs.readFileSync(path.join(dir, "calls"), "utf8")
      : "";
    return { code: r.status, err: r.stderr, calls };
  }
  const ok = JSON.stringify({
    BackendState: "Running",
    Self: { DNSName: `${NAME}.` },
    CertDomains: [NAME],
  });

  it("passes when the device is running under its name with a certificate domain", () => {
    const r = run(ok, { key: "tskey-auth-K", volume: false });
    assert.equal(r.err, "");
    assert.equal(r.code, 0);
    assert.ok(r.calls.includes("run -d --name tailnet-gateway"), r.calls);
    assert.ok(!r.calls.includes("tskey"), r.calls);
  });

  it("stops and names the tailnet's setting when it issues no certificate", () => {
    const r = run(
      JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: `${NAME}.` },
        CertDomains: [],
      }),
      { key: "tskey-auth-K", volume: false },
    );
    assert.notEqual(r.code, 0);
    assert.match(r.err, /switch HTTPS certificates on once/);
  });

  it("stops and names the real name when the tailnet gave the device another one", () => {
    const r = run(
      JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: `local-gateway-1.${DOMAIN}.` },
        CertDomains: [`local-gateway-1.${DOMAIN}`],
      }),
      { key: "tskey-auth-K", volume: false },
    );
    assert.notEqual(r.code, 0);
    assert.ok(r.err.includes(`local-gateway-1.${DOMAIN}.`), r.err);
    assert.ok(r.err.includes(NAME), r.err);
    // the field to change is named, and no part of the message is run as a command
    assert.ok(
      r.err.includes("ingress.tailnet.domain must be the tailnet's DNS name"),
      r.err,
    );
    assert.doesNotMatch(r.err, /command not found/);
  });

  it("stops when the device never reaches Running, and when the tailnet holds a device this machine has no state for", () => {
    const stuck = run(JSON.stringify({ BackendState: "NeedsLogin" }), {
      key: "tskey-auth-K",
      volume: false,
    });
    assert.notEqual(stuck.code, 0);
    assert.match(stuck.err, /did not join the tailnet/);
    const orphan = run(ok, { volume: false });
    assert.notEqual(orphan.code, 0);
    assert.match(orphan.err, /delete .* in the tailnet's admin console/);
    assert.ok(!orphan.calls.includes("run -d"), orphan.calls);
  });
});

describe("a device the spec no longer declares", () => {
  const withoutTailnet = HostSpecSchema.parse({
    ...yaml.parse(yaml.stringify(tailnetHost())),
    ingress: { provider: "none" },
    gateway: undefined,
  } as HostSpecInput);
  const convergeOf = (spec: ReturnType<typeof tailnetHost>) =>
    renderConverge({
      spec,
      ...files,
      ...(spec.gateway
        ? {
            gatewayEnv: gatewayEnv(
              spec,
              { ...TEST_SECRETS, gatewayBridgeSecret: "b".repeat(64) },
              ["acme/apps"],
            ),
          }
        : {}),
    });

  it("is removed by the converge of a spec with another provider or no gateway block, its state kept", () => {
    const c = convergeOf(withoutTailnet);
    assert.ok(c.includes("docker rm -f tailnet-gateway"), c);
    assert.ok(!c.includes("docker run -d --name tailnet-gateway"), c);
    assert.ok(!c.includes("volume rm -f tailnet-gateway-state"), c);
    assert.equal(
      spawnSync("bash", ["-n"], { input: c, encoding: "utf8" }).status,
      0,
    );
  });

  it("is not removed by the converge of a spec that declares it", () => {
    const c = convergeOf(tailnetHost());
    assert.ok(!c.includes("make sure no device of this host stays"), c);
    assert.ok(c.includes("docker run -d --name tailnet-gateway"), c);
  });
});

describe("the gateway's settings", () => {
  const spec = tailnetHost();
  const env = gatewayEnv(
    spec,
    { ...TEST_SECRETS, gatewayBridgeSecret: "b".repeat(64) },
    ["acme/apps"],
  );

  it("names the tailnet origins, and tells pods to come through Traefik", () => {
    assert.equal(env.GATEWAY_PUBLIC_ORIGIN, `https://${NAME}`);
    assert.equal(env.GATEWAY_APP_ORIGIN, `https://${NAME}:8443`);
    assert.equal(env.GATEWAY_POD_ORIGIN, "http://traefik");
  });

  it("routes the gateway by its tailnet name and by Traefik's own, and the app not at all", () => {
    const route = renderGatewayRoute(spec, files.gatewayRoute);
    assert.ok(route.includes(`Host(\`${NAME}\`) || Host(\`traefik\`)`), route);
  });

  it("is reached by the engine and by a pod through Traefik, not the tailnet name", () => {
    assert.equal(podGatewayOrigin(spec), "http://traefik");
    assert.equal(engineGatewayOrigin(spec), "http://traefik");
    const port = tailnetHost({
      transport: { provider: "local", local: { port: 8080 } },
    });
    assert.equal(engineGatewayOrigin(port), "http://traefik:8080");
    assert.equal(podGatewayOrigin(port), "http://traefik");
  });

  it("is sent to the loopback by the engine's fetch under Traefik's name", async () => {
    const urls: string[] = [];
    await assert.rejects(
      engineFetch(async (u) => {
        urls.push(u);
        return new Response("x");
      })("https://traefik/x"),
      { message: /http on this machine/ },
    );
    assert.deepEqual(urls, []);
  });
});

describe("init host --tailnet", () => {
  const tmp = () => tempDir("init-tailnet-");

  it("writes a host that parses, with the names and the steps a person needs", () => {
    const r = initHost({
      dir: tmp(),
      profile: "docker",
      gateway: true,
      tailnet: DOMAIN,
    });
    assert.deepEqual(r.errors, []);
    assert.equal(r.ok, true);
    assert.equal(r.spec?.ingress.provider, "tailnet");
    assert.equal(r.spec?.gateway?.host, NAME);
    const text = renderWritten(r);
    assert.ok(text.includes("HTTPS certificates"), text);
    assert.ok(text.includes(`https://${NAME}:8443`), text);
    assert.ok(text.includes(`hq login --server https://${NAME}`), text);
  });

  it("is refused without a gateway, with a name that is not a tailnet's, and on a server", () => {
    assert.match(
      initHost({
        dir: tmp(),
        profile: "docker",
        tailnet: DOMAIN,
      }).errors.join(),
      /--gateway/,
    );
    assert.match(
      initHost({
        dir: tmp(),
        profile: "docker",
        gateway: true,
        tailnet: "example.com",
      }).errors.join(),
      /tailnet's DNS name/,
    );
    assert.match(
      initHost({
        dir: tmp(),
        profile: "ssh",
        id: "x",
        zone: "dev.example.com",
        address: "203.0.113.5",
        email: "a@b.co",
        tailnet: DOMAIN,
      }).errors.join(),
      /--tailnet belongs to --profile docker/,
    );
  });

  it("writes no tailnet block without the flag", () => {
    const r = initHost({ dir: tmp(), profile: "docker", gateway: true });
    assert.equal(r.spec?.ingress.provider, "none");
    assert.equal(r.spec?.gateway?.host, "gateway.localhost");
  });
});

describe("the device's name is a field of the ingress", () => {
  const named = (device: string, over: Record<string, unknown> = {}) =>
    tailnetHost({
      ingress: {
        provider: "tailnet",
        tailnet: { domain: DOMAIN, tag: "tag:dev-env", device },
      },
      gateway: {
        host: `${device}.${DOMAIN}`,
        imageTag: "v1.0.0",
        app: { serve: "host" },
      },
      ...over,
    });

  it("replaces the name derived from the host id, in every origin and in the converge", () => {
    const spec = named("acme-gateway");
    assert.equal(tailnetDeviceName(spec), "acme-gateway");
    assert.equal(tailnetGatewayHost(spec), `acme-gateway.${DOMAIN}`);
    assertParts(podGateDefaults(spec), {
      appOrigin: `https://acme-gateway.${DOMAIN}:8443`,
    });
    const script = tailnetConverge(spec, undefined);
    assert.ok(script.includes("TS_HOSTNAME=acme-gateway"), script);
    assert.ok(script.includes(`"DNSName":"acme-gateway.${DOMAIN}."`), script);
    assert.ok(!script.includes("local-gateway"), script);
    // Without the field it is still the host's id and `-gateway`.
    assert.equal(tailnetDeviceName(tailnetHost()), "local-gateway");
  });

  it("is the gateway's name, and the spec is refused when they differ", () => {
    assert.match(
      refuses({
        ingress: {
          provider: "tailnet",
          tailnet: {
            domain: DOMAIN,
            tag: "tag:dev-env",
            device: "acme-gateway",
          },
        },
      }),
      /`ingress.tailnet.device`/,
    );
  });

  it("is a DNS label, and never the host's own device", () => {
    for (const bad of ["Acme", "a.b", "-a", "a_b", "x".repeat(64)])
      assert.match(
        refuses({
          ingress: {
            provider: "tailnet",
            tailnet: { domain: DOMAIN, tag: "tag:dev-env", device: bad },
          },
        }),
        /device name/,
      );
    for (const own of ["local", "local-2", "local-17"])
      assert.match(
        refuses({
          ingress: {
            provider: "tailnet",
            tailnet: { domain: DOMAIN, tag: "tag:dev-env", device: own },
          },
          gateway: {
            host: `${own}.${DOMAIN}`,
            imageTag: "v1.0.0",
            app: { serve: "host" },
          },
        }),
        /how the host's own device is named/,
      );
    // `local-gateway` and `local-x` are not the host's own.
    assert.equal(
      named("local-gateway").ingress.tailnet?.device,
      "local-gateway",
    );
    assert.equal(named("local-x").ingress.tailnet?.device, "local-x");
  });
});
