import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as net from "node:net";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import YAML from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { podEgress, renderProxyConfig } from "../src/container/egress.ts";
import { egressHosts } from "../src/egress/hosts.ts";
import { ENGINE_SOURCES } from "../src/egress/sources.ts";
import { hostImages, renderMachineImageBuild } from "../src/host/images.ts";
import { renderGatewayCompose } from "../src/host/gateway.ts";
import { readHostFiles } from "../src/host/files.ts";
import {
  machineEgressScript,
  provisionMachineEgress,
} from "../src/container/machine-egress.ts";
import { machineCaEnv } from "../src/pod/build.ts";
import { podGatewayFrontPorts } from "../src/container/front-network.ts";
import { renderNetEnvFile } from "../src/container/env.ts";
import { freshSpec, REPO_ROOT, localHost } from "./helpers/specs.ts";
import type { OpenStackArgs, StackHandle } from "../src/host/deps.ts";
import { provision } from "../src/container/single-container.ts";
import { provisionPod } from "../src/container/pod-provision.ts";
import {
  buildEgress,
  containerProxy,
  EGRESS_BUNDLES,
  EGRESS_DENIED_ADDRESSES,
  egressDeniedAddresses,
  expandEgressAllow,
  machineEgress,
} from "../src/pod/egress.ts";
import { ContainerConfigSchema } from "../src/schema/container-config.ts";
import { HostSpecSchema } from "../src/schema/host.ts";
import { containerConfigInput } from "./helpers/container-config.ts";
import { memberFile } from "./helpers/pod-read.ts";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  podInputFor,
} from "./container/helpers.ts";

/**
 * The machine's egress (pod/egress.ts): a host behind a proxy of its own, with a CA that re-signs
 * TLS, carried to every build and every container by the standard variables; and what a pod's own
 * proxy refuses to dial. The proxy URL is a secret here (it may carry a password): it is in no
 * command line and no log line, and the CA is a path, never content.
 */

// The password is a marker the tests look for in every output; the URL is built from it at run time.
const PROXY_PASSWORD = "s3cret-LEAK";
const SECRET_URL = `http://user:${PROXY_PASSWORD}@127.0.0.1:3128`;

const ssh = (over: Record<string, unknown> = {}) =>
  ({
    id: "remote",
    transport: { provider: "ssh" },
    ...over,
  }) as Parameters<typeof machineEgress>[0];

describe("where the machine's proxy and CA come from", () => {
  it("on a local transport, the standard variables the engine runs with (upper case first, then lower)", () => {
    assert.deepEqual(
      machineEgress(localHost(), {
        HTTPS_PROXY: "http://proxy.corp:3128",
        NO_PROXY: "localhost,.corp",
        SSL_CERT_FILE: "/etc/corp/ca.pem",
      }),
      {
        proxy: { url: "http://proxy.corp:3128", from: "HTTPS_PROXY" },
        noProxy: "localhost,.corp",
        caFile: "/etc/corp/ca.pem",
      },
    );
    assert.deepEqual(
      machineEgress(localHost(), {
        https_proxy: "http://p:1",
        no_proxy: "x",
        NODE_EXTRA_CA_CERTS: "/ca.pem",
      }),
      {
        proxy: { url: "http://p:1", from: "https_proxy" },
        noProxy: "x",
        caFile: "/ca.pem",
      },
    );
    assert.deepEqual(machineEgress(localHost(), {}), {});
  });

  it("on any other transport the engine's environment is not the host's: nothing is read from it", () => {
    assert.deepEqual(
      machineEgress(ssh(), {
        HTTPS_PROXY: "http://proxy.corp:3128",
        SSL_CERT_FILE: "/etc/corp/ca.pem",
      }),
      {},
    );
  });

  it("the host spec names the variables and the CA's path; an unset name is an error that names it and never falls back to a direct connection", () => {
    const spec = ssh({
      egress: {
        proxyFrom: "CORP_PROXY",
        noProxyFrom: "CORP_NO_PROXY",
        caFile: "/etc/corp/ca.pem",
      },
    });
    assert.deepEqual(
      machineEgress(spec, { CORP_PROXY: SECRET_URL, CORP_NO_PROXY: "a,b" }),
      {
        proxy: { url: SECRET_URL, from: "CORP_PROXY" },
        noProxy: "a,b",
        caFile: "/etc/corp/ca.pem",
      },
    );
    // The spec's name wins over the standard variables, on a local transport too.
    assert.deepEqual(
      machineEgress(localHost({ egress: { proxyFrom: "CORP_PROXY" } }), {
        CORP_PROXY: "http://a:1",
        HTTPS_PROXY: "http://b:2",
      }).proxy,
      { url: "http://a:1", from: "CORP_PROXY" },
    );
    assert.throws(() => machineEgress(spec, { HTTPS_PROXY: "http://b:2" }), {
      message:
        /`egress.proxyFrom` names CORP_PROXY, which is not set .* never falls back to a direct connection/,
    });
  });

  it("refuses a proxy that is not a URL (naming the variable, never its value) and a CA path that is not absolute", () => {
    let message = "";
    try {
      machineEgress(localHost(), { HTTPS_PROXY: "s3cret-LEAK.corp:3128/path" });
    } catch (e) {
      message = (e as Error).message;
    }
    assert.ok(message.includes("HTTPS_PROXY is not a proxy URL"), message);
    assert.ok(!message.includes("s3cret-LEAK"), message);
    assert.throws(
      () => machineEgress(localHost(), { SSL_CERT_FILE: "ca.pem" }),
      {
        message: /absolute path on the host/,
      },
    );
  });

  it("the schema takes the block and refuses a URL where a name belongs", () => {
    assert.deepEqual(
      localHost({
        egress: {
          proxyFrom: "CORP_PROXY",
          caFile: "/etc/corp/ca.pem",
          allow: ["github", "api.acme.example"],
        },
      }).egress,
      {
        proxyFrom: "CORP_PROXY",
        caFile: "/etc/corp/ca.pem",
        allow: ["github", "api.acme.example"],
      },
    );
    for (const egress of [
      { proxyFrom: "http://proxy:3128" },
      { caFile: "relative/ca.pem" },
      { allow: ["gitlab"] },
      { proxy: "http://proxy:3128" },
    ])
      assert.equal(
        HostSpecSchema.safeParse({ ...localHost(), egress }).success,
        false,
      );
  });
});

describe("the proxy as a container dials it", () => {
  it("a proxy on the machine's loopback is reached through the machine's name (credentials kept); any other is as it is", () => {
    assert.deepEqual(
      containerProxy({ proxy: { url: SECRET_URL, from: "X" }, noProxy: "a" }),
      {
        url: `http://user:${PROXY_PASSWORD}@host.docker.internal:3128`,
        noProxy: "a",
        viaMachine: true,
        host: "host.docker.internal",
      },
    );
    for (const url of [
      "http://localhost:3128",
      "http://[::1]:3128",
      "socks5h://127.0.0.2:1080",
    ])
      assert.equal(
        containerProxy({ proxy: { url, from: "X" } })?.viaMachine,
        true,
      );
    assert.deepEqual(
      containerProxy({ proxy: { url: "http://10.0.0.5:3128", from: "X" } }),
      {
        url: "http://10.0.0.5:3128",
        viaMachine: false,
        host: "10.0.0.5",
      },
    );
    assert.equal(containerProxy({}), undefined);
  });

  it("a build dials a loopback proxy over the machine's own network instead", () => {
    assert.deepEqual(
      buildEgress({ proxy: { url: SECRET_URL, from: "X" }, caFile: "/ca.pem" }),
      {
        proxy: { url: SECRET_URL },
        caFile: "/ca.pem",
        machineNetwork: true,
      },
    );
    assert.equal(
      buildEgress({ proxy: { url: "http://proxy.corp:3128", from: "X" } })
        .machineNetwork,
      false,
    );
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
    assert.deepEqual(deny, EGRESS_DENIED_ADDRESSES);
    for (const ip of [
      "169.254.169.254",
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "100.100.100.100",
      "0.0.0.0",
    ])
      assert.equal(refused(ip, deny), true);
    assert.equal(refused("140.82.112.3", deny), false);
    assert.deepEqual(
      ["fd00:ec2::254/128", "::1/128", "fe80::/10", "fc00::/7"].filter(
        (x) => !deny.includes(x),
      ),
      [],
    );
  });

  it("behind a machine proxy at a literal address: exactly that address is let through", () => {
    const deny = egressDeniedAddresses({ host: "10.1.2.3" });
    assert.equal(refused("10.1.2.3", deny), false);
    for (const ip of [
      "10.1.2.2",
      "10.1.2.4",
      "10.0.0.0",
      "10.255.255.255",
      "169.254.169.254",
      "127.0.0.1",
      "192.168.0.1",
    ])
      assert.equal(refused(ip, deny), true);
    // The rest of 10.0.0.0/8 is covered exactly: 24 prefixes, one per bit below /8.
    assert.equal(deny.filter((c) => c.startsWith("10.")).length, 24);
  });

  it("behind a machine proxy by name: the private ranges are the machine proxy's to decide; metadata, loopback and link-local stay refused", () => {
    const deny = egressDeniedAddresses({ host: "host.docker.internal" });
    assert.equal(refused("169.254.169.254", deny), true);
    assert.equal(refused("127.0.0.1", deny), true);
    assert.equal(refused("172.17.0.1", deny), false);
  });

  it("the proxy's config carries the list, and the pod plan chains to the machine's proxy", () => {
    const upstream = containerProxy({ proxy: { url: SECRET_URL, from: "X" } })!;
    const plan = podEgress("dev-alice", [{}], { upstream })!;
    assert.equal(plan.upstream, upstream);
    assert.deepEqual(plan.deny, egressDeniedAddresses(upstream));
    const config = YAML.parse(renderProxyConfig(plan));
    assert.deepEqual(config.proxy.upstream_deny_cidrs, plan.deny);
    // The machine's proxy reaches the sidecar through its env file, never through this file.
    assert.ok(!renderProxyConfig(plan).includes("s3cret-LEAK"));
  });
});

describe("named allowlists", () => {
  it("a name stands for its service's domains, each once; anything else is a domain", () => {
    assert.deepEqual(
      expandEgressAllow(["github", "api.acme.example", "npm", "github"]),
      [...EGRESS_BUNDLES.github, "api.acme.example", ...EGRESS_BUNDLES.npm],
    );
    assert.deepEqual(Object.keys(EGRESS_BUNDLES).sort(), [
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
    assert.deepEqual(manifest.egress?.proxy?.allow, ["pypi", "docker"]);
    const plan = podEgress("dev-alice", [manifest], { hostAllow: ["npm"] })!;
    for (const d of [
      ...EGRESS_BUNDLES.pypi,
      ...EGRESS_BUNDLES.docker,
      ...EGRESS_BUNDLES.npm,
    ])
      assert.ok(plan.allow.includes(d));
    assert.ok(!plan.allow.includes("pypi"));
    assert.equal(
      ContainerConfigSchema.safeParse({
        ...containerConfigInput(),
        egress: { proxy: { enabled: true, allow: ["crates"], secrets: [] } },
      }).success,
      false,
    );
  });

  it("the machine's own list names what the host's `egress.allow` adds", () => {
    const spec = localHost({
      image: { namespace: "ghcr.io/acme", signedBy: "acme/hq@main" },
      egress: { allow: ["docker"] },
    });
    const hosts = egressHosts({
      spec,
      sources: ENGINE_SOURCES,
      dockerfiles: {},
      plugins: [],
    } as never).map((h) => h.host);
    for (const x of EGRESS_BUNDLES.docker) assert.ok(hosts.includes(x), x);
  });
});

describe("the images built on the machine", () => {
  const images = [
    {
      ref: "localhost/hq/factory-base:5",
      dockerfile: "images/base/Dockerfile",
    },
  ];

  it("with no egress: the empty build context only, no proxy, the machine's network untouched", () => {
    const script = renderMachineImageBuild(images, "/engine");
    assert.ok(
      script.includes(`--build-context egress="$EGRESS_CONTEXT"`),
      script,
    );
    assert.doesNotMatch(
      script,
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
    assert.equal(spawnSync("bash", ["-n"], { input: script }).status, 0);
    const build = script.slice(script.indexOf("docker build"));
    assert.ok(!build.includes("s3cret-LEAK"), build);
    assert.ok(
      build.includes(
        "--build-arg HTTPS_PROXY --build-arg https_proxy --build-arg NO_PROXY --build-arg no_proxy",
      ),
      build,
    );
    assert.ok(build.includes("--network host"), build);
    assert.ok(
      build.includes(
        "--build-arg NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/hq-egress/ca.crt",
      ),
      build,
    );
    assert.equal(script.split("s3cret-LEAK").length - 1, 2); // the two exports
    assert.match(
      script,
      /^export HTTPS_PROXY='http:\/\/user:s3cret-LEAK@127\.0\.0\.1:3128'$/m,
    );
    assert.ok(
      script.includes(
        `install -m 0644 -- '/etc/corp/ca.pem' "$EGRESS_CONTEXT/ca.crt"`,
      ),
      script,
    );
  });

  it("runs: docker gets the proxy from its environment and the CA in the context; a missing CA file stops it before any build", () => {
    const dir = tempDir("hq-images-egress-");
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
    assert.equal(ok.status, 0);
    assert.ok(!`${ok.stdout}${ok.stderr}`.includes("s3cret-LEAK"));
    assert.ok(!`${ok.stdout}${ok.stderr}`.includes("TEST-CA-CONTENT"));
    const log = fs.readFileSync(record, "utf8");
    assert.ok(
      log.includes(`env HTTPS_PROXY=${SECRET_URL} no_proxy=localhost`),
      log,
    );
    assert.ok(log.includes("context: ca.crt"), log);
    assert.ok(log.includes("ca: TEST-CA-CONTENT"), log);
    assert.ok(!log.split("\n")[0]?.includes("s3cret-LEAK"));
    fs.rmSync(record);
    const missing = run(path.join(dir, "absent.pem"));
    assert.notEqual(missing.status, 0);
    assert.ok(
      missing.stderr.includes("is not on this machine"),
      missing.stderr,
    );
    assert.equal(fs.existsSync(record), false);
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
    await hostImages(localHost(), {
      ...deps,
      env: {
        HTTPS_PROXY: "http://proxy.corp:3128",
        SSL_CERT_FILE: "/etc/corp/ca.pem",
      },
    });
    const first = opened[0]!.entry;
    // The CA and the proxy's shape are the stage's input; the proxy's address is its secret, never its input.
    assertParts(first.input, {
      egress: {
        proxy: true,
        caFile: "/etc/corp/ca.pem",
        machineNetwork: false,
      },
    });
    assert.ok(!JSON.stringify(first.input).includes("proxy.corp"));
    assert.deepEqual(first.secrets, { HTTPS_PROXY: "http://proxy.corp:3128" });
    opened.length = 0;
    await hostImages(localHost(), { ...deps, env: {} });
    assertParts(opened[0]!.entry.input, {
      egress: { proxy: false, machineNetwork: false },
    });
    assert.deepEqual(opened[0]!.entry.secrets, {});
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
    assert.deepEqual(app.extra_hosts, ["host.docker.internal:host-gateway"]);
    assert.ok((app.env_file as unknown[]).includes(`${dir}/proxy.env`));
    assert.ok(
      (app.volumes as unknown[]).includes(
        `${dir}/ca.crt:/opt/factory/machine-ca.crt:ro`,
      ),
    );
    assert.ok(
      JSON.stringify(app.environment).includes("/opt/factory/machine-ca.crt"),
    );
    // The URL is in the 0600 file only, rewritten for the container; the CA is a path.
    assert.equal(script.split("s3cret-LEAK").length - 1, 2);
    assert.ok(
      script.includes(
        `HTTPS_PROXY='http://user:${PROXY_PASSWORD}@host.docker.internal:3128'`,
      ),
      script,
    );
    assert.ok(
      script.includes(
        `install -m 0644 -- '/etc/corp/ca.pem' '${dir}/ca.crt.tmp'`,
      ),
      script,
    );
    // The CA is copied on the host by its path: the engine never opened it (there is no such
    // file where the engine runs), so its content cannot reach a log, the record or the store.
    assert.equal(fs.existsSync("/etc/corp/ca.pem"), false);
    assert.ok(!JSON.stringify(compose).includes("s3cret-LEAK"));
    for (const line of f.logs) assert.ok(!line.includes("s3cret-LEAK"), line);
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
    assert.notEqual(proxy, undefined);
    const sidecar = proxy![1];
    assert.deepEqual(sidecar.extra_hosts, [
      "host.docker.internal:host-gateway",
    ]);
    assert.ok(
      (sidecar.env_file as unknown[]).includes(
        "/opt/factory/egress-machine/proxy.env",
      ),
    );
    assert.ok(
      JSON.stringify(sidecar.environment).includes(
        "/etc/ssl/certs:/etc/iron-proxy/machine-ca",
      ),
    );
    assert.ok(
      (sidecar.volumes as unknown[]).includes(
        "/opt/factory/egress-machine/ca.crt:/etc/iron-proxy/machine-ca/ca.crt:ro",
      ),
    );
    for (const [name, s] of Object.entries(services)) {
      if (s === sidecar) continue;
      assert.ok(!`${name} ${JSON.stringify(s)}`.includes("egress-machine"));
      assert.equal(s.extra_hosts, undefined);
    }
    assert.ok(!JSON.stringify(compose).includes("s3cret-LEAK"));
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
    assert.ok(!JSON.stringify(compose).includes("iron-proxy"));
    assert.deepEqual(services.net!.extra_hosts, [
      "host.docker.internal:host-gateway",
    ]);
    const members = Object.entries(services).filter(
      ([, s]) =>
        String(s.network_mode ?? "").startsWith("service:net") &&
        JSON.stringify(s).includes("FACTORY_SSH_PORT"),
    );
    assert.ok(members.length > 0);
    for (const [, m] of members) {
      assert.equal(m.extra_hosts, undefined);
      assert.ok(
        (m.env_file as unknown[]).includes(
          "/opt/factory/egress-machine/proxy.env",
        ),
      );
      assert.ok(
        (m.volumes as unknown[]).includes(
          "/opt/factory/egress-machine/ca.crt:/opt/factory/machine-ca.crt:ro",
        ),
      );
      assert.ok(JSON.stringify(m.environment).includes("FACTORY_MACHINE_CA"));
    }
    assert.ok(!JSON.stringify(compose).includes("s3cret-LEAK"));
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
          machineEgress(localHost(), { [name]: bad });
        } catch (e) {
          message = (e as Error).message;
        }
        assert.deepEqual(
          { bad, refused: message !== "" },
          {
            bad,
            refused: true,
          },
        );
        assert.ok(!message.includes("touch"), message);
      }
    }
    assert.equal(
      machineEgress(localHost(), { SSL_CERT_FILE: "/etc/ssl/corp-ca_1.pem" })
        .caFile,
      "/etc/ssl/corp-ca_1.pem",
    );
  });

  it("the build script quotes the path in its messages too: a hostile one runs nothing", () => {
    const dir = tempDir("hq-images-hostile-");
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
            [{ ref: "localhost/hq/factory-base:5", dockerfile: "Dockerfile" }],
            dir,
            { caFile: bad, machineNetwork: false },
          ),
        ],
        { encoding: "utf8", env: { PATH: process.env.PATH } },
      );
      assert.notEqual(run.status, 0);
      assert.equal(fs.existsSync(marker), false);
      // The path is printed as it is, inside a quoted word.
      assert.ok(run.stderr.includes(bad), run.stderr);
    }
  });
});

describe("a member that dials out itself trusts the machine's CA in every tool, not only in a login shell", () => {
  it("the container's own environment names the mounted file for Node and the rebuilt bundle for Python, curl and pip", () => {
    assert.deepEqual(machineCaEnv(), {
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
      assert.equal(app.environment![k], v);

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
    assert.ok(members.length > 0);
    for (const m of members)
      for (const [k, v] of Object.entries(machineCaEnv()))
        assert.equal(m.environment![k], v);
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
    assert.deepEqual(svc.env_file, ["/opt/factory/egress-machine/proxy.env"]);
    assert.deepEqual(svc.extra_hosts, ["host.docker.internal:host-gateway"]);
    assert.deepEqual(
      [
        "gateway-data:/data",
        "/opt/factory/egress-machine/ca.crt:/opt/factory/machine-ca.crt:ro",
      ].filter((x) => !svc.volumes.includes(x)),
      [],
    );
    assert.equal(
      svc.environment.NODE_EXTRA_CA_CERTS,
      "/opt/factory/machine-ca.crt",
    );
    assert.ok(!JSON.stringify(out).includes("s3cret-LEAK"));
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
    assert.equal(remote.extra_hosts, undefined);
    assert.notEqual(remote.env_file, undefined);
    const caOnly = YAML.parse(render({ caFile: machine.caFile })).services
      .gateway;
    assert.equal(caOnly.env_file, undefined);
    assert.equal(caOnly.volumes.length, 2);
    assert.equal(render(), render({}));
    assert.doesNotMatch(render(), /@@[A-Z_]+@@|egress-machine|extra_hosts/);
    assert.equal(
      YAML.parse(render()).services.gateway.environment.NODE_EXTRA_CA_CERTS,
      undefined,
    );
  });

  it("a converge writes the files first: the proxy variables (0600) and the CA copy, by path", () => {
    const spec = localHost();
    const m = provisionMachineEgress(spec, {
      HTTPS_PROXY: SECRET_URL,
      SSL_CERT_FILE: "/etc/corp/ca.pem",
    })!;
    assert.equal(m.model.proxy?.viaMachine, true);
    const script = machineEgressScript(m);
    assert.ok(
      script.includes(
        `HTTPS_PROXY='http://user:${PROXY_PASSWORD}@host.docker.internal:3128'`,
      ),
      script,
    );
    assert.ok(script.includes(`install -m 0644 -- '/etc/corp/ca.pem'`), script);
    assert.equal(provisionMachineEgress(spec, {}), undefined);
  });
});

describe("a proxy on the machine's loopback must also answer where a container dials it", () => {
  it("the provision script asks the host, at the bridge's address, before anything starts; nothing there is refused with the address named", () => {
    const m = provisionMachineEgress(localHost(), {
      HTTPS_PROXY: "http://127.0.0.1:3128",
    })!;
    assert.equal(m.loopbackProxyPort, 3128);
    const script = machineEgressScript(m);
    assert.equal(spawnSync("bash", ["-n"], { input: script }).status, 0);
    const dir = tempDir("hq-bridge-check-");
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
    const server = net.createServer().listen(0, "127.0.0.1");
    return new Promise<void>((resolve, reject) => {
      server.on("listening", () => {
        try {
          const open = check((server.address() as net.AddressInfo).port);
          assert.equal(open.status, 0);
          server.close();
          const closed = check(1);
          assert.equal(closed.status, 1);
          assert.ok(
            closed.stderr.includes("nothing answers at 127.0.0.1:1"),
            closed.stderr,
          );
          assert.ok(
            closed.stderr.includes("listens on this machine's loopback"),
            closed.stderr,
          );
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
  });

  it("a proxy that is not on the loopback is not asked about; neither is a machine with no proxy", () => {
    const remote = provisionMachineEgress(localHost(), {
      HTTPS_PROXY: "http://proxy.corp:3128",
    })!;
    assert.equal(remote.loopbackProxyPort, undefined);
    assert.ok(!machineEgressScript(remote).includes("/dev/tcp"));
    assert.ok(
      !machineEgressScript(
        provisionMachineEgress(localHost(), {
          SSL_CERT_FILE: "/etc/corp/ca.pem",
        }),
      ).includes("/dev/tcp"),
    );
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
    assert.deepEqual(podGatewayFrontPorts(thisMachine()), [80]);
    // The proxy's own plan cannot carry it: `traefik` is not an allowed name and its address is refused.
    const plan = podEgress("dev-alice", [{}], {
      gatewayHost: "gateway.localhost",
    })!;
    assert.ok(!plan.allow.includes("traefik"));
    assert.ok(plan.deny.includes("172.16.0.0/12"));
    const env = renderNetEnvFile(
      "dev",
      { proxyIp: "172.31.0.2", subnet: "172.31.0.0/24" },
      undefined,
      [],
      podGatewayFrontPorts(thisMachine()),
    );
    assert.ok(env.includes("FACTORY_EGRESS_FRONT_PORTS='80'"), env);
  });

  it("a gateway at a public name is the proxy's allow list's, and opens nothing", () => {
    assert.deepEqual(podGatewayFrontPorts(freshSpec()), []);
    assert.ok(
      !renderNetEnvFile(
        "dev",
        { proxyIp: "172.31.0.2", subnet: "172.31.0.0/24" },
        undefined,
        [],
        [],
      ).includes("FACTORY_EGRESS_FRONT_PORTS"),
    );
    // Without the proxy there is no lockdown to make an exception to.
    assert.ok(
      !renderNetEnvFile("dev", undefined, undefined, [], [80]).includes(
        "FACTORY_EGRESS_FRONT_PORTS",
      ),
    );
  });
});
