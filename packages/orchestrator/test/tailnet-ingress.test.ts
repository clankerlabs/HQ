import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it, expect } from "@jest/globals";
import yaml from "yaml";
import { renderConverge } from "../src/host/converge.js";
import { readHostFiles } from "../src/host/files.js";
import { gatewayEnv, renderGatewayRoute } from "../src/host/gateway.js";
import { engineFetch } from "../src/host/loopback-fetch.js";
import { initHost, renderInitHost } from "../src/init-host.js";
import { ingressProvider } from "../src/providers/ingress/index.js";
import {
  tailnetConverge,
  tailnetConvergeSecret,
  tailnetServeConfig,
} from "../src/providers/ingress/tailnet.js";
import {
  engineGatewayOrigin,
  podGatewayOrigin,
} from "../src/container/front-network.js";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import { podGateDefaults } from "../src/schema/gateway-config.js";
import { experimentalHostNotes } from "../src/experimental.js";
import {
  tailnetAppOrigin,
  tailnetDeviceName,
  tailnetGatewayHost,
} from "../src/schema/tailnet.js";
import { fakeFetch, tailscaleOAuthRoute } from "./helpers/fake-fetch.js";
import { REPO_ROOT, TEST_SECRETS } from "./helpers/specs.js";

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
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    gateway: { host: NAME, imageTag: "v1.0.0", app: { serve: "host" } },
    ...over,
  } as HostSpecInput);

const refuses = (over: Record<string, unknown>) => {
  const r = HostSpecSchema.safeParse({
    ...yaml.parse(yaml.stringify(tailnetHost())),
    ...over,
  });
  expect(r.success).toBe(false);
  return r.success ? "" : r.error.issues.map((i) => i.message).join("\n");
};

describe("the names", () => {
  it("derive from the host id and the tailnet, and the app is a second port of the same name", () => {
    const spec = tailnetHost();
    expect(tailnetDeviceName(spec)).toBe("local-gateway");
    expect(tailnetGatewayHost(spec)).toBe(NAME);
    expect(tailnetAppOrigin(NAME)).toBe(`https://${NAME}:8443`);
    expect(podGateDefaults(spec)).toMatchObject({
      zone: "localhost",
      appOrigin: `https://${NAME}:8443`,
    });
  });
});

describe("the host spec", () => {
  it("accepts a host that is this machine with its gateway on the tailnet", () => {
    expect(tailnetHost().ingress.provider).toBe("tailnet");
    expect(tailnetHost().ingress.tailnet?.oauthFrom.clientId).toBe(
      "secret:tailscaleOAuthClientId",
    );
  });

  it("needs its tailnet block, and the block is for no other provider", () => {
    expect(refuses({ ingress: { provider: "tailnet" } })).toMatch(
      /needs `ingress.tailnet`/,
    );
    expect(
      refuses({
        ingress: {
          provider: "none",
          tailnet: { domain: DOMAIN, tag: "tag:dev-env" },
        },
      }),
    ).toMatch(/belongs to `ingress.provider: tailnet`/);
  });

  it("takes only a tailnet's own DNS name and a tag", () => {
    expect(
      refuses({
        ingress: {
          provider: "tailnet",
          tailnet: { domain: "example.com", tag: "tag:dev-env" },
        },
      }),
    ).toMatch(/tailnet's DNS name/);
    expect(
      refuses({
        ingress: {
          provider: "tailnet",
          tailnet: { domain: DOMAIN, tag: "dev-env" },
        },
      }),
    ).toMatch(/ACL tag/);
  });

  it("is for a host that is this machine, with the gateway named after the device and the app served by the host", () => {
    expect(
      refuses({
        transport: { provider: "ssh", ssh: { address: "203.0.113.5" } },
      }).length,
    ).toBeGreaterThan(0);
    expect(
      refuses({
        gateway: {
          host: `other.${DOMAIN}`,
          imageTag: "v1.0.0",
          app: { serve: "host" },
        },
      }),
    ).toContain(NAME);
    expect(refuses({ gateway: { host: NAME, imageTag: "v1.0.0" } })).toMatch(
      /app.serve/,
    );
    expect(refuses({ gateway: undefined })).toMatch(/gateway/);
    expect(
      refuses({ dns: { provider: "manual", zones: ["acme.example"] } }),
    ).toMatch(/localhost/);
  });

  it("is labelled experimental where the host's notes are printed", () => {
    expect(experimentalHostNotes(tailnetHost()).join("\n")).toMatch(/tailnet/);
  });
});

describe("the serve file", () => {
  it("serves the gateway on 443 and the app on 8443 over HTTPS, and never funnels", () => {
    const cfg = JSON.parse(tailnetServeConfig(tailnetHost())) as {
      TCP: Record<string, { HTTPS: boolean }>;
      Web: Record<string, { Handlers: Record<string, { Proxy: string }> }>;
    };
    expect(cfg.TCP).toEqual({
      "443": { HTTPS: true },
      "8443": { HTTPS: true },
    });
    expect(cfg.Web["${TS_CERT_DOMAIN}:443"]!.Handlers["/"]!.Proxy).toBe(
      "http://gateway:8787",
    );
    expect(cfg.Web["${TS_CERT_DOMAIN}:8443"]!.Handlers["/"]!.Proxy).toBe(
      "http://gateway:8788",
    );
    expect(tailnetServeConfig(tailnetHost())).not.toMatch(/funnel/i);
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
    expect(await tailnetConvergeSecret(tailnetHost(), get, fetch)).toBe(
      "tskey-auth-NEW",
    );
    const mint = calls.find((c) => c.url.endsWith("/tailnet/-/keys"))!;
    expect(JSON.parse(mint.body!).capabilities.devices.create).toEqual({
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
    expect(
      await tailnetConvergeSecret(tailnetHost(), get, fetch),
    ).toBeUndefined();
    expect(calls.some((c) => c.url.endsWith("/tailnet/-/keys"))).toBe(false);
  });

  it("says which scope is missing when the tailnet refuses the client", async () => {
    const { fetch } = fakeFetch([
      tailscaleOAuthRoute({ clientId: "cid", clientSecret: "csec" }),
      (c) =>
        c.url.endsWith("/tailnet/-/devices")
          ? { status: 403, body: { message: "no" } }
          : undefined,
    ]);
    await expect(
      tailnetConvergeSecret(tailnetHost(), get, fetch),
    ).rejects.toThrow(/devices:core/);
  });

  it("is asked for by the provider's preflight, and the host publishes no name", () => {
    const p = ingressProvider(tailnetHost());
    expect(p.publishesNames).toBe(false);
    expect(p.requiresTunnelId).toBe(false);
    expect(() => p.checkConverge(tailnetHost(), "")).toThrow();
    expect(p.dnsTarget(undefined, "203.0.113.5")).toBeUndefined();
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
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
    }
  });

  it("publishes no port, is not privileged, drops every capability and has a read-only root", () => {
    const c = commandsOf(script);
    expect(c.slice(c.indexOf("docker run -d"))).not.toMatch(
      /\s-p\s|--publish|--privileged|--net(work)?[ =]host|--cap-add/,
    );
    expect(c).toContain("--network traefik-public");
    expect(c).toContain("--cap-drop ALL");
    expect(c).toContain("--read-only");
    expect(c).toMatch(/TS_USERSPACE=true/);
    expect(c).not.toMatch(/funnel/i);
    expect(c).toContain("ghcr.io/tailscale/tailscale:v1.106.6@sha256:");
  });

  it("puts the join key in a private file and never on a command line", () => {
    const lines = script.split("\n");
    const write = lines.find((l) => l.includes("tskey-auth-SECRETKEY"))!;
    expect(write).toContain("auth.env");
    expect(
      lines.filter((l) => l.includes("tskey-auth-SECRETKEY")),
    ).toHaveLength(1);
    expect(script.indexOf("umask 077")).toBeLessThan(
      script.indexOf("tskey-auth-SECRETKEY"),
    );
    expect(tailnetConverge(tailnetHost(), undefined)).not.toContain(
      "tskey-auth",
    );
  });

  it("starts again from nothing with a key, and refuses a device it has no state for without one", () => {
    expect(script).toContain("docker volume rm -f tailnet-gateway-state");
    const without = tailnetConverge(tailnetHost(), undefined);
    expect(without).not.toContain("docker volume rm");
    expect(without).toContain(`delete ${NAME} in the tailnet's admin console`);
  });

  it("checks the name and the certificates and says what to switch on", () => {
    expect(script).toContain(`"DNSName":"${NAME}."`);
    expect(script).toContain(
      "HTTPS certificates on once in the tailnet's settings",
    );
    expect(script).toContain('"BackendState":"Running"');
  });

  it("has no backtick, dollar or parenthesis run as shell inside an error message", () => {
    for (const s of [script, tailnetConverge(tailnetHost(), undefined)])
      for (const line of s.split("\n").filter((l) => l.includes("::error::")))
        expect(line.replace(/\$\{TS_NAME:-an unknown name\}/, "")).not.toMatch(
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
    expect(at("tailnet-gateway")).toBeGreaterThan(
      at("docker-compose.traefik.yml"),
    );
    for (const word of [
      "apt-get",
      "systemctl",
      "tailscale up",
      "tailscaled --",
    ])
      expect(commandsOf(full)).not.toContain(word);
    expect(
      spawnSync("bash", ["-n"], { input: full, encoding: "utf8" }).status,
    ).toBe(0);
  });
});

describe("the converge script, run against a docker that says what a tailnet says", () => {
  /** A `docker` that answers `inspect`, `exec` and `volume` from a state directory, and records every call. */
  function run(
    status: string,
    o: { key?: string; volume: boolean },
  ): { code: number | null; err: string; calls: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailnet-"));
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
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.calls).toContain("run -d --name tailnet-gateway");
    expect(r.calls).not.toContain("tskey");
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
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/switch HTTPS certificates on once/);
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
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(`local-gateway-1.${DOMAIN}.`);
    expect(r.err).toContain(NAME);
    // the field to change is named, and no part of the message is run as a command
    expect(r.err).toContain(
      "ingress.tailnet.domain must be the tailnet's DNS name",
    );
    expect(r.err).not.toMatch(/command not found/);
  });

  it("stops when the device never reaches Running, and when the tailnet holds a device this machine has no state for", () => {
    const stuck = run(JSON.stringify({ BackendState: "NeedsLogin" }), {
      key: "tskey-auth-K",
      volume: false,
    });
    expect(stuck.code).not.toBe(0);
    expect(stuck.err).toMatch(/did not join the tailnet/);
    const orphan = run(ok, { volume: false });
    expect(orphan.code).not.toBe(0);
    expect(orphan.err).toMatch(/delete .* in the tailnet's admin console/);
    expect(orphan.calls).not.toContain("run -d");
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
    expect(c).toContain("docker rm -f tailnet-gateway");
    expect(c).not.toContain("docker run -d --name tailnet-gateway");
    expect(c).not.toContain("volume rm -f tailnet-gateway-state");
    expect(
      spawnSync("bash", ["-n"], { input: c, encoding: "utf8" }).status,
    ).toBe(0);
  });

  it("is not removed by the converge of a spec that declares it", () => {
    const c = convergeOf(tailnetHost());
    expect(c).not.toContain("make sure no device of this host stays");
    expect(c).toContain("docker run -d --name tailnet-gateway");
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
    expect(env.GATEWAY_PUBLIC_ORIGIN).toBe(`https://${NAME}`);
    expect(env.GATEWAY_APP_ORIGIN).toBe(`https://${NAME}:8443`);
    expect(env.GATEWAY_POD_ORIGIN).toBe("http://traefik");
  });

  it("routes the gateway by its tailnet name and by Traefik's own, and the app not at all", () => {
    const route = renderGatewayRoute(spec, files.gatewayRoute);
    expect(route).toContain(`Host(\`${NAME}\`) || Host(\`traefik\`)`);
  });

  it("is reached by the engine and by a pod through Traefik, not the tailnet name", () => {
    expect(podGatewayOrigin(spec)).toBe("http://traefik");
    expect(engineGatewayOrigin(spec)).toBe("http://traefik");
    const port = tailnetHost({
      transport: { provider: "local", local: { port: 8080 } },
    });
    expect(engineGatewayOrigin(port)).toBe("http://traefik:8080");
    expect(podGatewayOrigin(port)).toBe("http://traefik");
  });

  it("is sent to the loopback by the engine's fetch under Traefik's name", async () => {
    const urls: string[] = [];
    await expect(
      engineFetch(async (u) => {
        urls.push(u);
        return new Response("x");
      })("https://traefik/x"),
    ).rejects.toThrow(/http on this machine/);
    expect(urls).toEqual([]);
  });
});

describe("init host --tailnet", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "init-tailnet-"));

  it("writes a host that parses, with the names and the steps a person needs", () => {
    const r = initHost({
      dir: tmp(),
      profile: "docker",
      gateway: true,
      tailnet: DOMAIN,
    });
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.spec?.ingress.provider).toBe("tailnet");
    expect(r.spec?.gateway?.host).toBe(NAME);
    const text = renderInitHost(r);
    expect(text).toContain("HTTPS certificates");
    expect(text).toContain(`https://${NAME}:8443`);
    expect(text).toContain(`hq login --server https://${NAME}`);
  });

  it("is refused without a gateway, with a name that is not a tailnet's, and on a server", () => {
    expect(
      initHost({
        dir: tmp(),
        profile: "docker",
        tailnet: DOMAIN,
      }).errors.join(),
    ).toMatch(/--gateway/);
    expect(
      initHost({
        dir: tmp(),
        profile: "docker",
        gateway: true,
        tailnet: "example.com",
      }).errors.join(),
    ).toMatch(/tailnet's DNS name/);
    expect(
      initHost({
        dir: tmp(),
        profile: "ssh",
        id: "x",
        zone: "dev.example.com",
        address: "203.0.113.5",
        email: "a@b.co",
        tailnet: DOMAIN,
      }).errors.join(),
    ).toMatch(/--tailnet belongs to --profile docker/);
  });

  it("writes no tailnet block without the flag", () => {
    const r = initHost({ dir: tmp(), profile: "docker", gateway: true });
    expect(r.spec?.ingress.provider).toBe("none");
    expect(r.spec?.gateway?.host).toBe("gateway.localhost");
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
    expect(tailnetDeviceName(spec)).toBe("acme-gateway");
    expect(tailnetGatewayHost(spec)).toBe(`acme-gateway.${DOMAIN}`);
    expect(podGateDefaults(spec)).toMatchObject({
      appOrigin: `https://acme-gateway.${DOMAIN}:8443`,
    });
    const script = tailnetConverge(spec, undefined);
    expect(script).toContain("TS_HOSTNAME=acme-gateway");
    expect(script).toContain(`"DNSName":"acme-gateway.${DOMAIN}."`);
    expect(script).not.toContain("local-gateway");
    // Without the field it is still the host's id and `-gateway`.
    expect(tailnetDeviceName(tailnetHost())).toBe("local-gateway");
  });

  it("is the gateway's name, and the spec is refused when they differ", () => {
    expect(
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
    ).toMatch(/`ingress.tailnet.device`/);
  });

  it("is a DNS label, and never the host's own device", () => {
    for (const bad of ["Acme", "a.b", "-a", "a_b", "x".repeat(64)])
      expect(
        refuses({
          ingress: {
            provider: "tailnet",
            tailnet: { domain: DOMAIN, tag: "tag:dev-env", device: bad },
          },
        }),
      ).toMatch(/device name/);
    for (const own of ["local", "local-2", "local-17"])
      expect(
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
      ).toMatch(/how the host's own device is named/);
    // `local-gateway` and `local-x` are not the host's own.
    expect(named("local-gateway").ingress.tailnet?.device).toBe(
      "local-gateway",
    );
    expect(named("local-x").ingress.tailnet?.device).toBe("local-x");
  });
});
