import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import YAML from "yaml";
import { podEgress, renderProxyConfig } from "../src/container/egress.js";
import { egressHosts } from "../src/egress/hosts.js";
import { ENGINE_SOURCES } from "../src/egress/sources.js";
import { hostImages, renderMachineImageBuild } from "../src/host/images.js";
import { renderGatewayCompose } from "../src/host/gateway.js";
import { readHostFiles } from "../src/host/files.js";
import {
  machineEgressScript,
  provisionMachineEgress,
} from "../src/container/machine-egress.js";
import { machineCaEnv } from "../src/pod/build.js";
import { podGatewayFrontPorts } from "../src/container/front-network.js";
import { renderNetEnvFile } from "../src/container/env.js";
import { freshSpec, REPO_ROOT } from "./helpers/specs.js";
import type { OpenStackArgs, StackHandle } from "../src/host/engine.js";
import { provision, provisionPod } from "../src/container/lifecycle.js";
import {
  buildEgress,
  containerProxy,
  EGRESS_BUNDLES,
  EGRESS_DENIED_ADDRESSES,
  egressDeniedAddresses,
  expandEgressAllow,
  machineEgress,
} from "../src/pod/egress.js";
import { ContainerConfigSchema } from "../src/schema/container-config.js";
import {
  HostSpecSchema,
  type HostSpec,
  type HostSpecInput,
} from "../src/schema/host.js";
import { containerConfigInput } from "./helpers/container-config.js";
import { memberFile } from "./helpers/pod-read.js";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  podInputFor,
} from "./container/helpers.js";

/**
 * The machine's egress (pod/egress.ts): a host behind a proxy of its own, with a CA that re-signs
 * TLS, carried to every build and every container by the standard variables; and what a pod's own
 * proxy refuses to dial. The proxy URL is a secret here (it may carry a password): it is in no
 * command line and no log line, and the CA is a path, never content.
 */

// The password is a marker the tests look for in every output; the URL is built from it at run time.
const PROXY_PASSWORD = "s3cret-LEAK";
const SECRET_URL = `http://user:${PROXY_PASSWORD}@127.0.0.1:3128`;

const here = (over: Record<string, unknown> = {}): HostSpec =>
  HostSpecSchema.parse({
    id: "local",
    namePrefix: "local",
    machine: { provider: "existing" },
    runtime: "compose",
    transport: { provider: "local" },
    ingress: { provider: "none" },
    access: { provider: "none" },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    image: { namespace: "localhost/hq" },
    ...over,
  } as HostSpecInput);

const ssh = (over: Record<string, unknown> = {}) =>
  ({
    id: "remote",
    transport: { provider: "ssh" },
    ...over,
  }) as Parameters<typeof machineEgress>[0];

describe("where the machine's proxy and CA come from", () => {
  it("on a local transport, the standard variables the engine runs with (upper case first, then lower)", () => {
    expect(
      machineEgress(here(), {
        HTTPS_PROXY: "http://proxy.corp:3128",
        NO_PROXY: "localhost,.corp",
        SSL_CERT_FILE: "/etc/corp/ca.pem",
      }),
    ).toEqual({
      proxy: { url: "http://proxy.corp:3128", from: "HTTPS_PROXY" },
      noProxy: "localhost,.corp",
      caFile: "/etc/corp/ca.pem",
    });
    expect(
      machineEgress(here(), {
        https_proxy: "http://p:1",
        no_proxy: "x",
        NODE_EXTRA_CA_CERTS: "/ca.pem",
      }),
    ).toEqual({
      proxy: { url: "http://p:1", from: "https_proxy" },
      noProxy: "x",
      caFile: "/ca.pem",
    });
    expect(machineEgress(here(), {})).toEqual({});
  });

  it("on any other transport the engine's environment is not the host's: nothing is read from it", () => {
    expect(
      machineEgress(ssh(), {
        HTTPS_PROXY: "http://proxy.corp:3128",
        SSL_CERT_FILE: "/etc/corp/ca.pem",
      }),
    ).toEqual({});
  });

  it("the host spec names the variables and the CA's path; an unset name is an error that names it and never falls back to a direct connection", () => {
    const spec = ssh({
      egress: {
        proxyFrom: "CORP_PROXY",
        noProxyFrom: "CORP_NO_PROXY",
        caFile: "/etc/corp/ca.pem",
      },
    });
    expect(
      machineEgress(spec, { CORP_PROXY: SECRET_URL, CORP_NO_PROXY: "a,b" }),
    ).toEqual({
      proxy: { url: SECRET_URL, from: "CORP_PROXY" },
      noProxy: "a,b",
      caFile: "/etc/corp/ca.pem",
    });
    // The spec's name wins over the standard variables, on a local transport too.
    expect(
      machineEgress(here({ egress: { proxyFrom: "CORP_PROXY" } }), {
        CORP_PROXY: "http://a:1",
        HTTPS_PROXY: "http://b:2",
      }).proxy,
    ).toEqual({ url: "http://a:1", from: "CORP_PROXY" });
    expect(() => machineEgress(spec, { HTTPS_PROXY: "http://b:2" })).toThrow(
      /`egress.proxyFrom` names CORP_PROXY, which is not set .* never falls back to a direct connection/,
    );
  });

  it("refuses a proxy that is not a URL (naming the variable, never its value) and a CA path that is not absolute", () => {
    let message = "";
    try {
      machineEgress(here(), { HTTPS_PROXY: "s3cret-LEAK.corp:3128/path" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("HTTPS_PROXY is not a proxy URL");
    expect(message).not.toContain("s3cret-LEAK");
    expect(() => machineEgress(here(), { SSL_CERT_FILE: "ca.pem" })).toThrow(
      /absolute path on the host/,
    );
  });

  it("the schema takes the block and refuses a URL where a name belongs", () => {
    expect(
      here({
        egress: {
          proxyFrom: "CORP_PROXY",
          caFile: "/etc/corp/ca.pem",
          allow: ["github", "api.acme.example"],
        },
      }).egress,
    ).toEqual({
      proxyFrom: "CORP_PROXY",
      caFile: "/etc/corp/ca.pem",
      allow: ["github", "api.acme.example"],
    });
    for (const egress of [
      { proxyFrom: "http://proxy:3128" },
      { caFile: "relative/ca.pem" },
      { allow: ["gitlab"] },
      { proxy: "http://proxy:3128" },
    ])
      expect(HostSpecSchema.safeParse({ ...here(), egress }).success).toBe(
        false,
      );
  });
});

describe("the proxy as a container dials it", () => {
  it("a proxy on the machine's loopback is reached through the machine's name (credentials kept); any other is as it is", () => {
    expect(
      containerProxy({ proxy: { url: SECRET_URL, from: "X" }, noProxy: "a" }),
    ).toEqual({
      url: `http://user:${PROXY_PASSWORD}@host.docker.internal:3128`,
      noProxy: "a",
      viaMachine: true,
      host: "host.docker.internal",
    });
    for (const url of [
      "http://localhost:3128",
      "http://[::1]:3128",
      "socks5h://127.0.0.2:1080",
    ])
      expect(containerProxy({ proxy: { url, from: "X" } })?.viaMachine).toBe(
        true,
      );
    expect(
      containerProxy({ proxy: { url: "http://10.0.0.5:3128", from: "X" } }),
    ).toEqual({
      url: "http://10.0.0.5:3128",
      viaMachine: false,
      host: "10.0.0.5",
    });
    expect(containerProxy({})).toBeUndefined();
  });

  it("a build dials a loopback proxy over the machine's own network instead", () => {
    expect(
      buildEgress({ proxy: { url: SECRET_URL, from: "X" }, caFile: "/ca.pem" }),
    ).toEqual({
      proxy: { url: SECRET_URL },
      caFile: "/ca.pem",
      machineNetwork: true,
    });
    expect(
      buildEgress({ proxy: { url: "http://proxy.corp:3128", from: "X" } })
        .machineNetwork,
    ).toBe(false);
  });
});

describe("what a pod's proxy refuses to dial", () => {
  const v4 = (ip: string) =>
    ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
  const inV4 = (ip: string, cidr: string) => {
    const [base, len] = cidr.split("/");
    const size = 2 ** (32 - Number(len));
    const start = v4(base!);
    return v4(ip) >= start && v4(ip) < start + size;
  };
  const refused = (ip: string, deny: string[]) =>
    deny.filter((c) => !c.includes(":")).some((c) => inV4(ip, c));

  it("with nothing in the way: cloud metadata, loopback, link-local and every private range", () => {
    const deny = egressDeniedAddresses();
    expect(deny).toEqual(EGRESS_DENIED_ADDRESSES);
    for (const ip of [
      "169.254.169.254",
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "100.100.100.100",
      "0.0.0.0",
    ])
      expect(refused(ip, deny)).toBe(true);
    expect(refused("140.82.112.3", deny)).toBe(false);
    expect(deny).toEqual(
      expect.arrayContaining([
        "fd00:ec2::254/128",
        "::1/128",
        "fe80::/10",
        "fc00::/7",
      ]),
    );
  });

  it("behind a machine proxy at a literal address: exactly that address is let through", () => {
    const deny = egressDeniedAddresses({ host: "10.1.2.3" });
    expect(refused("10.1.2.3", deny)).toBe(false);
    for (const ip of [
      "10.1.2.2",
      "10.1.2.4",
      "10.0.0.0",
      "10.255.255.255",
      "169.254.169.254",
      "127.0.0.1",
      "192.168.0.1",
    ])
      expect(refused(ip, deny)).toBe(true);
    // The rest of 10.0.0.0/8 is covered exactly: 24 prefixes, one per bit below /8.
    expect(deny.filter((c) => c.startsWith("10."))).toHaveLength(24);
  });

  it("behind a machine proxy by name: the private ranges are the machine proxy's to decide; metadata, loopback and link-local stay refused", () => {
    const deny = egressDeniedAddresses({ host: "host.docker.internal" });
    expect(refused("169.254.169.254", deny)).toBe(true);
    expect(refused("127.0.0.1", deny)).toBe(true);
    expect(refused("172.17.0.1", deny)).toBe(false);
  });

  it("the proxy's config carries the list, and the pod plan chains to the machine's proxy", () => {
    const upstream = containerProxy({ proxy: { url: SECRET_URL, from: "X" } })!;
    const plan = podEgress("dev-alice", [{}], { upstream })!;
    expect(plan.upstream).toBe(upstream);
    expect(plan.deny).toEqual(egressDeniedAddresses(upstream));
    const config = YAML.parse(renderProxyConfig(plan));
    expect(config.proxy.upstream_deny_cidrs).toEqual(plan.deny);
    // The machine's proxy reaches the sidecar through its env file, never through this file.
    expect(renderProxyConfig(plan)).not.toContain("s3cret-LEAK");
  });
});

describe("named allowlists", () => {
  it("a name stands for its service's domains, each once; anything else is a domain", () => {
    expect(
      expandEgressAllow(["github", "api.acme.example", "npm", "github"]),
    ).toEqual([
      ...EGRESS_BUNDLES.github,
      "api.acme.example",
      ...EGRESS_BUNDLES.npm,
    ]);
    expect(Object.keys(EGRESS_BUNDLES).sort()).toEqual([
      "docker",
      "github",
      "npm",
      "pypi",
    ]);
  });

  it("a member lists them, and the host's `egress.allow` adds to every pod", () => {
    const manifest = ContainerConfigSchema.parse({
      ...containerConfigInput(),
      egress: {
        proxy: { enabled: true, allow: ["pypi", "docker"], secrets: [] },
      },
    });
    expect(manifest.egress?.proxy?.allow).toEqual(["pypi", "docker"]);
    const plan = podEgress("dev-alice", [manifest], { hostAllow: ["npm"] })!;
    for (const d of [
      ...EGRESS_BUNDLES.pypi,
      ...EGRESS_BUNDLES.docker,
      ...EGRESS_BUNDLES.npm,
    ])
      expect(plan.allow).toContain(d);
    expect(plan.allow).not.toContain("pypi");
    expect(
      ContainerConfigSchema.safeParse({
        ...containerConfigInput(),
        egress: { proxy: { enabled: true, allow: ["crates"], secrets: [] } },
      }).success,
    ).toBe(false);
  });

  it("the machine's own list names what the host's `egress.allow` adds", () => {
    const spec = here({
      image: { namespace: "ghcr.io/acme", signedBy: "acme/hq@main" },
      egress: { allow: ["docker"] },
    });
    const hosts = egressHosts({
      spec,
      sources: ENGINE_SOURCES,
      dockerfiles: {},
      plugins: [],
    } as never).map((h) => h.host);
    expect(hosts).toEqual(expect.arrayContaining([...EGRESS_BUNDLES.docker]));
  });
});

describe("the images built on the machine", () => {
  const images = [
    {
      ref: "localhost/hq/factory-base:1",
      dockerfile: "images/base/Dockerfile",
    },
  ];

  it("with no egress: the empty build context only, no proxy, the machine's network untouched", () => {
    const script = renderMachineImageBuild(images, "/engine");
    expect(script).toContain(`--build-context egress="$EGRESS_CONTEXT"`);
    expect(script).not.toMatch(
      /PROXY|--network|NODE_EXTRA_CA_CERTS|install -m/,
    );
  });

  it("behind a proxy with a CA: the URL only in the build's environment, the names as build arguments, the CA copied by path into the context", () => {
    const script = renderMachineImageBuild(
      images,
      "/engine",
      buildEgress({
        proxy: { url: SECRET_URL, from: "X" },
        noProxy: "localhost",
        caFile: "/etc/corp/ca.pem",
      }),
    );
    expect(spawnSync("bash", ["-n"], { input: script }).status).toBe(0);
    const build = script.slice(script.indexOf("docker build"));
    expect(build).not.toContain("s3cret-LEAK");
    expect(build).toContain(
      "--build-arg HTTPS_PROXY --build-arg https_proxy --build-arg NO_PROXY --build-arg no_proxy",
    );
    expect(build).toContain("--network host");
    expect(build).toContain(
      "--build-arg NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/hq-egress/ca.crt",
    );
    expect(script.split("s3cret-LEAK").length - 1).toBe(2); // the two exports
    expect(script).toMatch(
      /^export HTTPS_PROXY='http:\/\/user:s3cret-LEAK@127\.0\.0\.1:3128'$/m,
    );
    expect(script).toContain(
      `install -m 0644 -- '/etc/corp/ca.pem' "$EGRESS_CONTEXT/ca.crt"`,
    );
  });

  it("runs: docker gets the proxy from its environment and the CA in the context; a missing CA file stops it before any build", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-images-egress-"));
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const record = path.join(dir, "docker.log");
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/bash
ctx=""; for a in "$@"; do case "$a" in egress=*) ctx="\${a#egress=}" ;; esac; done
{ echo "argv: $*"; echo "env HTTPS_PROXY=$HTTPS_PROXY no_proxy=$no_proxy"; echo "context: $(ls "$ctx")"; echo "ca: $(cat "$ctx/ca.crt")"; } >> '${record}'
`,
      { mode: 0o755 },
    );
    const ca = path.join(dir, "ca.pem");
    fs.writeFileSync(ca, "TEST-CA-CONTENT\n");
    const run = (caFile: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          renderMachineImageBuild(
            images,
            dir,
            buildEgress({
              proxy: { url: SECRET_URL, from: "X" },
              noProxy: "localhost",
              caFile,
            }),
          ),
        ],
        { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}` } },
      );
    const ok = run(ca);
    expect(ok.status).toBe(0);
    expect(`${ok.stdout}${ok.stderr}`).not.toContain("s3cret-LEAK");
    expect(`${ok.stdout}${ok.stderr}`).not.toContain("TEST-CA-CONTENT");
    const log = fs.readFileSync(record, "utf8");
    expect(log).toContain(`env HTTPS_PROXY=${SECRET_URL} no_proxy=localhost`);
    expect(log).toContain("context: ca.crt");
    expect(log).toContain("ca: TEST-CA-CONTENT");
    expect(log.split("\n")[0]).not.toContain("s3cret-LEAK");
    fs.rmSync(record);
    const missing = run(path.join(dir, "absent.pem"));
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("is not on this machine");
    expect(fs.existsSync(record)).toBe(false);
  });

  it("`hq host images` reads the engine's environment it is given", async () => {
    const opened: OpenStackArgs[] = [];
    const deps = {
      automation: {
        open: async (args: OpenStackArgs): Promise<StackHandle> => {
          opened.push(args);
          return {
            preview: async () => ({ steps: [], summary: {} }),
            up: async () => ({}),
            refresh: async () => {},
            destroy: async () => ({ steps: [] }),
            outputs: async () => ({}),
            hostConfig: async () => undefined,
            export: async () => ({ resources: [] }),
          };
        },
      },
      fetch: async (): Promise<never> => {
        throw new Error("no network in this test");
      },
      log: () => {},
      engineRoot: "/engine",
      revision: () => "r",
    };
    await hostImages(here(), {
      ...deps,
      env: {
        HTTPS_PROXY: "http://proxy.corp:3128",
        SSL_CERT_FILE: "/etc/corp/ca.pem",
      },
    });
    const first = opened[0]!.entry;
    // The CA and the proxy's shape are the stage's input; the proxy's address is its secret, never its input.
    expect(first.input).toMatchObject({
      egress: {
        proxy: true,
        caFile: "/etc/corp/ca.pem",
        machineNetwork: false,
      },
    });
    expect(JSON.stringify(first.input)).not.toContain("proxy.corp");
    expect(first.secrets).toEqual({ HTTPS_PROXY: "http://proxy.corp:3128" });
    opened.length = 0;
    await hostImages(here(), { ...deps, env: {} });
    expect(opened[0]!.entry.input).toMatchObject({
      egress: { proxy: false, machineNetwork: false },
    });
    expect(opened[0]!.entry.secrets).toEqual({});
  });
});

describe("the containers behind the machine's proxy", () => {
  const corp = {
    egress: {
      proxyFrom: "CORP_PROXY",
      noProxyFrom: "CORP_NO_PROXY",
      caFile: "/etc/corp/ca.pem",
    },
  };
  const env = { CORP_PROXY: SECRET_URL, CORP_NO_PROXY: "localhost,.corp" };

  it("a single container: the variables in a 0600 file beside it, the CA copied on the host and mounted read-only, the machine's name for the loopback proxy", async () => {
    const f = await containerFake({ env });
    Object.assign(f.input.spec, corp);
    await provision(f.input, f.deps);
    const script = findScript(f, "docker-compose");
    const dir = "/opt/factory/egress-machine";
    const compose = YAML.parse(
      heredocFile(
        script,
        script
          .match(
            /cat > '([^']*docker-compose[^']*\.yml)\.tmp'|cat > '([^']*docker-compose[^']*\.yml)'/,
          )!
          .slice(1)
          .find(Boolean)!,
      ),
    );
    const app = Object.values(
      compose.services as Record<string, Record<string, unknown>>,
    )[0]!;
    expect(app.extra_hosts).toEqual(["host.docker.internal:host-gateway"]);
    expect(app.env_file).toEqual(expect.arrayContaining([`${dir}/proxy.env`]));
    expect(app.volumes).toEqual(
      expect.arrayContaining([`${dir}/ca.crt:/opt/factory/machine-ca.crt:ro`]),
    );
    expect(JSON.stringify(app.environment)).toContain(
      "/opt/factory/machine-ca.crt",
    );
    // The URL is in the 0600 file only, rewritten for the container; the CA is a path.
    expect(script.split("s3cret-LEAK").length - 1).toBe(2);
    expect(script).toContain(
      `HTTPS_PROXY='http://user:${PROXY_PASSWORD}@host.docker.internal:3128'`,
    );
    expect(script).toContain(
      `install -m 0644 -- '/etc/corp/ca.pem' '${dir}/ca.crt.tmp'`,
    );
    // The CA is copied on the host by its path: the engine never opened it (there is no such
    // file where the engine runs), so its content cannot reach a log, the record or the store.
    expect(fs.existsSync("/etc/corp/ca.pem")).toBe(false);
    expect(JSON.stringify(compose)).not.toContain("s3cret-LEAK");
    for (const line of f.logs) expect(line).not.toContain("s3cret-LEAK");
  });

  it("a pod with its own proxy: the proxy chains to the machine's (its variables, the CA beside its roots); the members see only the pod's proxy", async () => {
    const f = await containerFake({ env });
    Object.assign(f.input.spec, corp);
    // The first member keeps the pod's proxy on.
    const entries = defaultPodEntries();
    entries[0] = {
      ...entries[0]!,
      text: memberFile(
        3000,
        "web",
        {},
        { egress: { proxy: { enabled: true, allow: ["npm"], secrets: [] } } },
      ),
    };
    await provisionPod(podInputFor(f, { entries }), f.deps);
    const script = findScript(f, "pod-selected=");
    const compose = YAML.parse(
      heredocFile(
        script,
        script.match(/cat > '([^']*docker-compose[^']*\.yml\.tmp)'/)![1]!,
      ),
    );
    const services = compose.services as Record<
      string,
      Record<string, unknown>
    >;
    const proxy = Object.entries(services).find(([, s]) =>
      String(s.image).includes("iron-proxy"),
    );
    expect(proxy).toBeDefined();
    const sidecar = proxy![1];
    expect(sidecar.extra_hosts).toEqual(["host.docker.internal:host-gateway"]);
    expect(sidecar.env_file).toEqual(
      expect.arrayContaining(["/opt/factory/egress-machine/proxy.env"]),
    );
    expect(JSON.stringify(sidecar.environment)).toContain(
      "/etc/ssl/certs:/etc/iron-proxy/machine-ca",
    );
    expect(sidecar.volumes).toEqual(
      expect.arrayContaining([
        "/opt/factory/egress-machine/ca.crt:/etc/iron-proxy/machine-ca/ca.crt:ro",
      ]),
    );
    for (const [name, s] of Object.entries(services)) {
      if (s === sidecar) continue;
      expect(`${name} ${JSON.stringify(s)}`).not.toContain("egress-machine");
      expect(s.extra_hosts).toBeUndefined();
    }
    expect(JSON.stringify(compose)).not.toContain("s3cret-LEAK");
  });

  it("a pod with no proxy of its own: every member dials through the machine's (the variables, the CA), and `net`, whose resolver they share, knows the machine's name", async () => {
    const f = await containerFake({ env });
    Object.assign(f.input.spec, corp);
    await provisionPod(podInputFor(f), f.deps);
    const script = findScript(f, "pod-selected=");
    const compose = YAML.parse(
      heredocFile(
        script,
        script.match(/cat > '([^']*docker-compose[^']*\.yml\.tmp)'/)![1]!,
      ),
    );
    const services = compose.services as Record<
      string,
      Record<string, unknown>
    >;
    expect(JSON.stringify(compose)).not.toContain("iron-proxy");
    expect(services.net!.extra_hosts).toEqual([
      "host.docker.internal:host-gateway",
    ]);
    const members = Object.entries(services).filter(
      ([, s]) =>
        String(s.network_mode ?? "").startsWith("service:net") &&
        JSON.stringify(s).includes("FACTORY_SSH_PORT"),
    );
    expect(members.length).toBeGreaterThan(0);
    for (const [, m] of members) {
      expect(m.extra_hosts).toBeUndefined();
      expect(m.env_file).toEqual(
        expect.arrayContaining(["/opt/factory/egress-machine/proxy.env"]),
      );
      expect(m.volumes).toEqual(
        expect.arrayContaining([
          "/opt/factory/egress-machine/ca.crt:/opt/factory/machine-ca.crt:ro",
        ]),
      );
      expect(JSON.stringify(m.environment)).toContain("FACTORY_MACHINE_CA");
    }
    expect(JSON.stringify(compose)).not.toContain("s3cret-LEAK");
  });
});

describe("the CA path is a path, wherever it came from", () => {
  const hostile = [
    "/tmp/$(touch /tmp/hq-pwned).pem",
    "/tmp/`touch /tmp/hq-pwned`.pem",
    '/tmp/a"; touch /tmp/hq-pwned; echo ".pem',
    "/tmp/a b.pem",
    "/tmp/a\nb.pem",
  ];

  it("the engine's own variables are held to the host schema's pattern, and the refusal never prints the value", () => {
    for (const bad of hostile) {
      for (const name of ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]) {
        let message = "";
        try {
          machineEgress(here(), { [name]: bad });
        } catch (e) {
          message = (e as Error).message;
        }
        expect({ bad, refused: message !== "" }).toEqual({
          bad,
          refused: true,
        });
        expect(message).not.toContain("touch");
      }
    }
    expect(
      machineEgress(here(), { SSL_CERT_FILE: "/etc/ssl/corp-ca_1.pem" }).caFile,
    ).toBe("/etc/ssl/corp-ca_1.pem");
  });

  it("the build script quotes the path in its messages too: a hostile one runs nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-images-hostile-"));
    const marker = path.join(dir, "pwned");
    for (const bad of [
      `${dir}/$(touch ${marker}).pem`,
      `${dir}/\`touch ${marker}\`.pem`,
      `${dir}/a"; touch ${marker}; echo ".pem`,
    ]) {
      const run = spawnSync(
        "bash",
        [
          "-c",
          renderMachineImageBuild(
            [{ ref: "localhost/hq/factory-base:1", dockerfile: "Dockerfile" }],
            dir,
            { caFile: bad, machineNetwork: false },
          ),
        ],
        { encoding: "utf8", env: { PATH: process.env.PATH } },
      );
      expect(run.status).not.toBe(0);
      expect(fs.existsSync(marker)).toBe(false);
      // The path is printed as it is, inside a quoted word.
      expect(run.stderr).toContain(bad);
    }
  });
});

describe("a member that dials out itself trusts the machine's CA in every tool, not only in a login shell", () => {
  it("the container's own environment names the mounted file for Node and the rebuilt bundle for Python, curl and pip", () => {
    expect(machineCaEnv()).toEqual({
      FACTORY_MACHINE_CA: "/opt/factory/machine-ca.crt",
      NODE_EXTRA_CA_CERTS: "/opt/factory/machine-ca.crt",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
      CURL_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
      PIP_CERT: "/etc/ssl/certs/ca-certificates.crt",
    });
  });

  it("a single container and every pod member carry them in `environment`; the proxy's own sidecar does not", async () => {
    const f = await containerFake({
      env: { CORP_PROXY: SECRET_URL },
    });
    Object.assign(f.input.spec, {
      egress: { proxyFrom: "CORP_PROXY", caFile: "/etc/corp/ca.pem" },
    });
    await provision(f.input, f.deps);
    const single = findScript(f, "docker-compose");
    const composeOf = (script: string, re: RegExp) =>
      YAML.parse(
        heredocFile(script, script.match(re)!.slice(1).find(Boolean)!),
      );
    const app = Object.values(
      composeOf(
        single,
        /cat > '([^']*docker-compose[^']*\.yml)\.tmp'|cat > '([^']*docker-compose[^']*\.yml)'/,
      ).services as Record<string, Record<string, Record<string, string>>>,
    )[0]!;
    for (const [k, v] of Object.entries(machineCaEnv()))
      expect(app.environment![k]).toBe(v);

    const g = await containerFake({ env: { CORP_PROXY: SECRET_URL } });
    Object.assign(g.input.spec, {
      egress: { proxyFrom: "CORP_PROXY", caFile: "/etc/corp/ca.pem" },
    });
    await provisionPod(podInputFor(g), g.deps);
    const podScript = findScript(g, "pod-selected=");
    const services = composeOf(
      podScript,
      /cat > '([^']*docker-compose[^']*\.yml\.tmp)'/,
    ).services as Record<string, Record<string, Record<string, string>>>;
    const members = Object.values(services).filter((s) =>
      JSON.stringify(s).includes("FACTORY_SSH_PORT"),
    );
    expect(members.length).toBeGreaterThan(0);
    for (const m of members)
      for (const [k, v] of Object.entries(machineCaEnv()))
        expect(m.environment![k]).toBe(v);
  });
});

describe("the host's gateway behind the machine's proxy", () => {
  const template = () => readHostFiles(REPO_ROOT).gatewayCompose;
  const machine = {
    proxy: containerProxy({ proxy: { url: SECRET_URL, from: "X" } })!,
    envFile: "/opt/factory/egress-machine/proxy.env",
    caFile: "/opt/factory/egress-machine/ca.crt",
  };

  it("gets the same treatment as a member: the 0600 variables, the CA read-only, the machine's name for a loopback proxy", () => {
    const out = YAML.parse(
      renderGatewayCompose(
        template(),
        "ghcr.io/acme/factory-gateway",
        false,
        undefined,
        false,
        machine,
      ),
    );
    const svc = out.services.gateway;
    expect(svc.env_file).toEqual(["/opt/factory/egress-machine/proxy.env"]);
    expect(svc.extra_hosts).toEqual(["host.docker.internal:host-gateway"]);
    expect(svc.volumes).toEqual(
      expect.arrayContaining([
        "gateway-data:/data",
        "/opt/factory/egress-machine/ca.crt:/opt/factory/machine-ca.crt:ro",
      ]),
    );
    expect(svc.environment.NODE_EXTRA_CA_CERTS).toBe(
      "/opt/factory/machine-ca.crt",
    );
    expect(JSON.stringify(out)).not.toContain("s3cret-LEAK");
  });

  it("a proxy that is not on the machine's loopback needs no machine name; a CA alone needs no env file; no machine egress is the file it was", () => {
    const render = (m?: typeof machine | Record<string, unknown>) =>
      renderGatewayCompose(
        template(),
        "ghcr.io/acme/factory-gateway",
        false,
        undefined,
        false,
        m as never,
      );
    const remote = YAML.parse(
      render({
        ...machine,
        proxy: containerProxy({
          proxy: { url: "http://proxy.corp:3128", from: "X" },
        })!,
      }),
    ).services.gateway;
    expect(remote.extra_hosts).toBeUndefined();
    expect(remote.env_file).toBeDefined();
    const caOnly = YAML.parse(render({ caFile: machine.caFile })).services
      .gateway;
    expect(caOnly.env_file).toBeUndefined();
    expect(caOnly.volumes).toHaveLength(2);
    expect(render()).toBe(render({}));
    expect(render()).not.toMatch(/@@[A-Z_]+@@|egress-machine|extra_hosts/);
    expect(
      YAML.parse(render()).services.gateway.environment.NODE_EXTRA_CA_CERTS,
    ).toBeUndefined();
  });

  it("a converge writes the files first: the proxy variables (0600) and the CA copy, by path", () => {
    const spec = here();
    const m = provisionMachineEgress(spec, {
      HTTPS_PROXY: SECRET_URL,
      SSL_CERT_FILE: "/etc/corp/ca.pem",
    })!;
    expect(m.model.proxy?.viaMachine).toBe(true);
    const script = machineEgressScript(m);
    expect(script).toContain(
      `HTTPS_PROXY='http://user:${PROXY_PASSWORD}@host.docker.internal:3128'`,
    );
    expect(script).toContain(`install -m 0644 -- '/etc/corp/ca.pem'`);
    expect(provisionMachineEgress(spec, {})).toBeUndefined();
  });
});

describe("a proxy on the machine's loopback must also answer where a container dials it", () => {
  it("the provision script asks the host, at the bridge's address, before anything starts; nothing there is refused with the address named", () => {
    const m = provisionMachineEgress(here(), {
      HTTPS_PROXY: "http://127.0.0.1:3128",
    })!;
    expect(m.loopbackProxyPort).toBe(3128);
    const script = machineEgressScript(m);
    expect(spawnSync("bash", ["-n"], { input: script }).status).toBe(0);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-bridge-check-"));
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    // `docker network inspect bridge` says the bridge is at 127.0.0.1 here, so the check is about a
    // port on the machine this test runs on.
    fs.writeFileSync(path.join(bin, "docker"), "#!/bin/sh\necho 127.0.0.1\n", {
      mode: 0o755,
    });
    const only = script.slice(0, script.indexOf("[ -f"));
    const check = (port: number) =>
      spawnSync(
        "bash",
        [
          "-c",
          only
            .replace(/mkdir -p .*\n/, "")
            .replace(/chmod .*\n/, "")
            .split("3128")
            .join(String(port)),
        ],
        { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}` } },
      );
    const server = require("node:net").createServer().listen(0, "127.0.0.1");
    return new Promise<void>((resolve, reject) => {
      server.on("listening", () => {
        try {
          const open = check(server.address().port);
          expect(open.status).toBe(0);
          server.close();
          const closed = check(1);
          expect(closed.status).toBe(1);
          expect(closed.stderr).toContain("nothing answers at 127.0.0.1:1");
          expect(closed.stderr).toContain("listens on this machine's loopback");
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
  });

  it("a proxy that is not on the loopback is not asked about; neither is a machine with no proxy", () => {
    const remote = provisionMachineEgress(here(), {
      HTTPS_PROXY: "http://proxy.corp:3128",
    })!;
    expect(remote.loopbackProxyPort).toBeUndefined();
    expect(machineEgressScript(remote)).not.toContain("/dev/tcp");
    expect(
      machineEgressScript(
        provisionMachineEgress(here(), { SSL_CERT_FILE: "/etc/corp/ca.pem" }),
      ),
    ).not.toContain("/dev/tcp");
  });
});

describe("a pod behind the proxy on a host that is this machine still reaches its gateway", () => {
  const thisMachine = (port?: number) =>
    freshSpec({
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local", ...(port ? { local: { port } } : {}) },
      ingress: { provider: "none" },
      access: { provider: "none" },
      dns: { provider: "manual", zones: ["localhost"] },
      gateway: { host: "gateway.localhost", imageTag: "v1.0.0" },
    } as never);

  it("the broker is Traefik by name, a private bridge address the proxy refuses and is not on: net lets exactly that TCP port through over the pod's front network", () => {
    expect(podGatewayFrontPorts(thisMachine())).toEqual([80]);
    // The proxy's own plan cannot carry it: `traefik` is not an allowed name and its address is refused.
    const plan = podEgress("dev-alice", [{}], {
      gatewayHost: "gateway.localhost",
    })!;
    expect(plan.allow).not.toContain("traefik");
    expect(plan.deny).toContain("172.16.0.0/12");
    const env = renderNetEnvFile(
      "dev",
      { proxyIp: "172.31.0.2", subnet: "172.31.0.0/24" },
      undefined,
      [],
      podGatewayFrontPorts(thisMachine()),
    );
    expect(env).toContain("FACTORY_EGRESS_FRONT_PORTS='80'");
  });

  it("a gateway at a public name is the proxy's allow list's, and opens nothing", () => {
    expect(podGatewayFrontPorts(freshSpec())).toEqual([]);
    expect(
      renderNetEnvFile(
        "dev",
        { proxyIp: "172.31.0.2", subnet: "172.31.0.0/24" },
        undefined,
        [],
        [],
      ),
    ).not.toContain("FACTORY_EGRESS_FRONT_PORTS");
    // Without the proxy there is no lockdown to make an exception to.
    expect(
      renderNetEnvFile("dev", undefined, undefined, [], [80]),
    ).not.toContain("FACTORY_EGRESS_FRONT_PORTS");
  });
});
