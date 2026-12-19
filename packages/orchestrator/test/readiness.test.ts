import { afterAll, beforeAll, describe, it, expect, jest } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initHost } from "../src/init-host.js";
import { infoFormat } from "../src/runtime/compose/engine.js";
import {
  defaultProbes,
  readiness,
  renderReadiness,
  type ExecResult,
  type ReadinessProbes,
} from "../src/readiness.js";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.js";
import { spawnSync } from "node:child_process";
import { defaultTailscaleCli, type TailscaleCli } from "../src/host/tailnet.js";
import { loadSpec, REPO_ROOT } from "./helpers/specs.js";
import * as yaml from "yaml";
import { renderTemplate } from "../src/init.js";
import { KIND_NODE_IMAGE } from "../src/providers/machine/kind-pin.js";

/**
 * Whether the kubernetes runtime counts as built. This release does not run pods on a cluster from its verbs
 * (the kube transport), so the doctor skips a cluster host; the kind checks below are what it runs for a kind
 * host once the runtime is built, and the tests say so by building it for their own duration.
 */
let mockKubernetesBuilt = false;
jest.mock("../src/runtime/index.js", () => {
  const real = jest.requireActual<typeof import("../src/runtime/index.js")>(
    "../src/runtime/index.js",
  );
  // One object per runtime, as the seam's table has: the profile match compares them by identity.
  let built: ReturnType<typeof real.runtimeOf> | undefined;
  const runtimeOf = (spec: Parameters<typeof real.runtimeOf>[0]) => {
    if (spec.runtime !== "kubernetes" || !mockKubernetesBuilt)
      return real.runtimeOf(spec);
    built ??= {
      ...real.runtimeOf(spec),
      built: true,
      notBuilt: undefined,
    };
    return built;
  };
  return {
    ...real,
    runtimeOf,
    assertRuntimeBuilt: (
      spec: Parameters<typeof real.assertRuntimeBuilt>[0],
    ) => {
      const r = runtimeOf(spec);
      if (!r.built) throw new Error(`host ${spec.id}: ${r.notBuilt}`);
    },
  };
});

/**
 * The readiness section of `doctor --host`: the checks of the host's profile, one line each, `ok`, `missing`,
 * `failed`, `warning` or `skip`, 10 s per probe, and never a billed call. Every probe goes through the seam
 * here, so the tests see each program run and each request made.
 */

const NO_CLIENT: TailscaleCli = {
  run: async () => ({ code: 127, out: "", err: "" }),
};
const CONNECTED: TailscaleCli = {
  run: async (args) =>
    args[0] === "version"
      ? { code: 0, out: "1.106.4\n", err: "" }
      : {
          code: 0,
          out: JSON.stringify({
            BackendState: "Running",
            Self: { DNSName: "me.example.ts.net." },
          }),
          err: "",
        },
};

/** A machine: answers for the programs it has, a record of every program run and request made. */
function machine(
  o: {
    programs?: Record<string, ExecResult>;
    tailscale?: TailscaleCli;
    tcp?: boolean | "hang";
    fetch?: (url: string) => { status: number; body: string };
    env?: NodeJS.ProcessEnv;
    arch?: string;
    timeoutMs?: number;
  } = {},
) {
  const ran: string[] = [];
  const requests: {
    url: string;
    method: string;
    headers: Record<string, string>;
  }[] = [];
  const probes: ReadinessProbes = {
    exec: async (cmd, args) => {
      const line = [cmd, ...args].join(" ");
      ran.push(line);
      const key = Object.keys(o.programs ?? {}).find((k) => line.startsWith(k));
      return key ? o.programs![key]! : { code: 127, out: "", err: "" };
    },
    tailscale: o.tailscale ?? NO_CLIENT,
    probeTcp: (host, port) =>
      o.tcp === "hang"
        ? new Promise(() => {})
        : (ran.push(`tcp ${host}:${port}`), Promise.resolve(o.tcp ?? false)),
    fetch: async (url, init) => {
      requests.push({
        url,
        method: init?.method ?? "GET",
        headers: init?.headers ?? {},
      });
      const r = o.fetch?.(url) ?? { status: 599, body: "" };
      return {
        ok: r.status < 300,
        status: r.status,
        text: async () => r.body,
      };
    },
    env: o.env ?? {},
    arch: o.arch ?? "x64",
    now: () => new Date("2026-12-17T00:00:00Z"),
    ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
  };
  return { probes, ran, requests };
}

const DOCKER: Record<string, ExecResult> = {
  "docker info": { code: 0, out: "29.1.0\n", err: "" },
  "docker compose version": { code: 0, out: "2.40.0\n", err: "" },
};

function dockerHost(gateway = false): HostSpec {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-"));
  const r = initHost({ dir, profile: "docker", gateway });
  expect(r.ok).toBe(true);
  return r.spec!;
}

const lines = (r: { lines: { check: string; status: string }[] }) =>
  r.lines.map((l) => `${l.status} ${l.check}`);

/** The spec `init host --profile kind` writes, rendered from the template as init host fills it. */
function kindHost(): HostSpec {
  const tpl = fs.readFileSync(
    path.join(REPO_ROOT, "packages/orchestrator/templates/hosts/kind.yml.tpl"),
    "utf8",
  );
  return HostSpecSchema.parse(
    yaml.parse(renderTemplate(tpl, { id: "local", app: "local-host" })),
  );
}

const KIND_DOCKER: Record<string, ExecResult> = {
  "docker info --format {{.ServerVersion}}": {
    code: 0,
    out: "29.1.0\n",
    err: "",
  },
  "docker info --format {{.CgroupVersion}}": { code: 0, out: "2\n", err: "" },
};

describe("the readiness of a kind host in this release, the runtime unbuilt", () => {
  it("every check is one optional skip naming why, nothing is probed, and the host is ready", async () => {
    const m = machine({ programs: KIND_DOCKER });
    const r = await readiness(kindHost(), m.probes);
    expect(r.profiles).toEqual(["kind"]);
    expect(r.lines).toHaveLength(5);
    for (const l of r.lines) {
      expect(l.status).toBe("skip");
      expect(l.required).toBe(false);
      expect(l.message).toMatch(
        /^pods on a cluster \(`runtime: kubernetes`\) are not built in this release/,
      );
    }
    expect(r.ok).toBe(true);
    expect(m.ran).toEqual([]);
    expect(m.requests).toEqual([]);
  });
});

describe("the readiness of a kind host, once the kubernetes runtime is built", () => {
  beforeAll(() => {
    mockKubernetesBuilt = true;
  });
  afterAll(() => {
    mockKubernetesBuilt = false;
  });

  it("before host up: Docker on cgroup v2 is ready, no compose asked, and the cluster is a skip naming host up", async () => {
    const m = machine({ programs: KIND_DOCKER });
    const r = await readiness(kindHost(), m.probes);
    expect(r.profiles).toEqual(["kind"]);
    expect(lines(r)).toEqual([
      "ok engine",
      "skip kube",
      "ok arch",
      "missing tailscale",
      "skip secrets",
    ]);
    expect(r.ok).toBe(true);
    const text = renderReadiness(r);
    expect(text).toContain("readiness of host local (profile kind):");
    expect(text).toContain(
      "ok       engine: Docker 29.1.0 answers, on cgroup v2 (what the kind node's kubelet needs)",
    );
    expect(text).toContain(
      "skip     kube: the cluster hq-local is not made yet: `hq host up --host local` makes it in this machine's Docker",
    );
    expect(m.ran).toEqual([
      `docker info --format ${infoFormat("docker")}`,
      "docker info --format {{.CgroupVersion}}",
      "docker inspect --format {{.State.Running}} {{.Config.Image}} hq-local-control-plane",
    ]);
    expect(m.requests).toEqual([]);
  });

  it("a cgroup v1 Docker is not ready, named; a stopped node fails; another node image is a warning; the pinned one is ok", async () => {
    const v1 = await readiness(
      kindHost(),
      machine({
        programs: {
          ...KIND_DOCKER,
          "docker info --format {{.CgroupVersion}}": {
            code: 0,
            out: "1\n",
            err: "",
          },
        },
      }).probes,
    );
    expect(v1.ok).toBe(false);
    expect(v1.lines[0]).toMatchObject({ check: "engine", status: "failed" });
    expect(v1.lines[0]!.message).toContain(
      "answers on cgroup 1, and the kind node's kubelet runs only on cgroup v2",
    );
    const node = (out: string) =>
      readiness(
        kindHost(),
        machine({
          programs: {
            ...KIND_DOCKER,
            "docker inspect": { code: 0, out, err: "" },
          },
        }).probes,
      );
    const stopped = await node(`false ${KIND_NODE_IMAGE}\n`);
    expect(stopped.lines[1]).toMatchObject({ check: "kube", status: "failed" });
    expect(stopped.lines[1]!.message).toContain(
      "`docker start hq-local-control-plane`",
    );
    expect(stopped.ok).toBe(false);
    const other = await node("true kindest/node:v1.31.12\n");
    expect(other.lines[1]).toMatchObject({ check: "kube", status: "warning" });
    expect(other.lines[1]!.message).toContain(
      "runs kindest/node:v1.31.12, and host local makes it with kindest/node:",
    );
    expect(other.ok).toBe(true);
    const ok = await node(`true ${KIND_NODE_IMAGE}\n`);
    expect(ok.lines[1]).toMatchObject({ check: "kube", status: "ok" });
    expect(ok.lines[1]!.message).toMatch(
      /^the cluster hq-local's node runs \(hq-local-control-plane\), its kubeconfig .*\/kubeconfig$/,
    );
  });
});

describe("the readiness of a docker host", () => {
  it("Docker answers and there is no Tailscale: ready, with tailscale missing and optional", async () => {
    const m = machine({ programs: DOCKER });
    const r = await readiness(dockerHost(true), m.probes);
    expect(r.profiles).toEqual(["docker"]);
    expect(lines(r)).toEqual([
      "ok engine",
      "ok arch",
      "missing tailscale",
      "skip secrets",
    ]);
    expect(r.ok).toBe(true);
    const text = renderReadiness(r);
    expect(text).toContain("readiness of host local (profile docker):");
    expect(text).toContain(
      "ok       engine: Docker 29.1.0 answers, with compose 2.40.0",
    );
    expect(text).toMatch(
      /^missing {2}tailscale: not installed on this machine \(optional: host local has no tailnet/m,
    );
    expect(text).toMatch(
      /^skip {5}secrets: the host reads 3: gatewayAppId, gatewayAppPrivateKey, gatewayBridgeSecret\. /m,
    );
    // Nothing but the two programs: no request, no TCP connect.
    expect(m.ran).toEqual([
      `docker info --format ${infoFormat("docker")}`,
      "docker compose version --short",
    ]);
    expect(m.requests).toEqual([]);
  });

  it("a host with no gateway reads no stored secret: its secrets line is ok", async () => {
    const r = await readiness(
      dockerHost(),
      machine({ programs: DOCKER }).probes,
    );
    expect(lines(r)).toEqual([
      "ok engine",
      "ok arch",
      "missing tailscale",
      "ok secrets",
    ]);
    expect(renderReadiness(r)).toMatch(
      /^ok {7}secrets: the host reads no stored secret/m,
    );
  });

  it("no docker command, or one that cannot reach the engine, is not ready", async () => {
    const none = await readiness(dockerHost(), machine().probes);
    expect(none.ok).toBe(false);
    expect(none.lines[0]).toMatchObject({
      check: "engine",
      status: "missing",
      required: true,
    });
    expect(none.lines[0]!.message).toContain("no `docker` command");
    const denied = await readiness(
      dockerHost(),
      machine({
        programs: {
          "docker info": {
            code: 1,
            out: "",
            err: "permission denied while trying to connect to the Docker daemon socket\n",
          },
        },
      }).probes,
    );
    expect(denied.lines[0]).toMatchObject({ status: "failed" });
    expect(denied.lines[0]!.message).toContain("permission denied");
    const noCompose = await readiness(
      dockerHost(),
      machine({ programs: { "docker info": DOCKER["docker info"]! } }).probes,
    );
    expect(noCompose.lines[0]).toMatchObject({ status: "missing" });
    expect(noCompose.lines[0]!.message).toContain("no compose plugin");
    const late = await readiness(
      dockerHost(),
      machine({
        programs: {
          "docker info": { code: 1, out: "", err: "", timedOut: true },
        },
      }).probes,
    );
    expect(late.lines[0]!.message).toContain("did not answer in 10 s");
  });

  it("runs the engine through sudo for `runAs: root`", async () => {
    const spec = HostSpecSchema.parse({
      ...dockerHost(),
      transport: { provider: "local", local: { runAs: "root" } },
    });
    const m = machine({
      programs: {
        "sudo -n docker info": DOCKER["docker info"]!,
        "sudo -n docker compose": DOCKER["docker compose version"]!,
      },
    });
    expect((await readiness(spec, m.probes)).lines[0]!.status).toBe("ok");
    expect(m.ran[0]).toBe(
      `sudo -n docker info --format ${infoFormat("docker")}`,
    );
  });

  describe("on Podman", () => {
    const podmanHost = (): HostSpec =>
      HostSpecSchema.parse({ ...dockerHost(), containerEngine: "podman" });
    const PODMAN: Record<string, ExecResult> = {
      "podman info": { code: 0, out: "4.9.3|false\n", err: "" },
      "podman compose version": { code: 0, out: "2.40.0\n", err: "" },
      "docker-compose": { code: 0, out: "2.40.0\n", err: "" },
    };

    it("answers through podman, never docker, and says which engine it found", async () => {
      const m = machine({ programs: PODMAN });
      const r = await readiness(podmanHost(), m.probes);
      expect(r.lines[0]).toMatchObject({
        check: "engine",
        status: "ok",
        message: "Podman 4.9.3 answers, with compose 2.40.0",
      });
      expect(m.ran.filter((l) => l.startsWith("docker "))).toEqual([]);
      expect(m.ran.slice(0, 2)).toEqual([
        `podman info --format ${infoFormat("podman")}`,
        "podman compose version --short",
      ]);
    });

    it("a machine that has only the other engine is told to name it, not switched to it", async () => {
      const r = await readiness(
        podmanHost(),
        machine({
          programs: { "docker --version": { code: 0, out: "", err: "" } },
        }).probes,
      );
      expect(r.ok).toBe(false);
      expect(r.lines[0]).toMatchObject({ status: "missing" });
      expect(r.lines[0]!.message).toBe(
        "no `podman` command on this machine, which has `docker`: set `containerEngine: docker` in the host spec, or install Podman",
      );
      const neither = await readiness(podmanHost(), machine().probes);
      expect(neither.lines[0]!.message).toBe(
        "no `podman` command on this machine: install Podman",
      );
    });

    it("an engine older than the oldest this release was run with is refused", async () => {
      const r = await readiness(
        podmanHost(),
        machine({
          programs: {
            ...PODMAN,
            "podman info": { code: 0, out: "4.3.1|false\n", err: "" },
          },
        }).probes,
      );
      expect(r.lines[0]).toMatchObject({ status: "failed" });
      expect(r.lines[0]!.message).toContain("older than 4.9");
    });

    it("no compose provider is its own refusal", async () => {
      const r = await readiness(
        podmanHost(),
        machine({ programs: { "podman info": PODMAN["podman info"]! } }).probes,
      );
      expect(r.lines[0]).toMatchObject({ status: "missing" });
      expect(r.lines[0]!.message).toContain("no compose provider");
    });

    it("`podman compose` runs docker-compose, which needs Podman's API socket: no socket is its own refusal", async () => {
      const noSocket: Record<string, ExecResult> = {
        ...PODMAN,
        "podman info": { code: 0, out: "5.0.0|false|false\n", err: "" },
      };
      const refused = await readiness(
        podmanHost(),
        machine({ programs: noSocket }).probes,
      );
      expect(refused.lines[0]).toMatchObject({ status: "failed" });
      expect(refused.lines[0]!.message).toContain("podman.socket");
      const listening = await readiness(
        podmanHost(),
        machine({
          programs: {
            ...PODMAN,
            "podman info": { code: 0, out: "5.0.0|false|true\n", err: "" },
          },
        }).probes,
      );
      expect(listening.lines[0]).toMatchObject({ status: "ok" });
    });

    it("podman-compose is refused, not run on a guess: it names containers `<project>_<service>_1` and the engine looks up `<project>-<service>-1`", async () => {
      const { "docker-compose": _gone, ...withoutDockerCompose } = PODMAN;
      const refused = await readiness(
        podmanHost(),
        machine({
          programs: {
            ...withoutDockerCompose,
            "podman-compose": { code: 0, out: "1.0.6\n", err: "" },
          },
        }).probes,
      );
      expect(refused.ok).toBe(false);
      expect(refused.lines[0]).toMatchObject({ status: "failed" });
      expect(refused.lines[0]!.message).toContain("runs `podman-compose`");
      expect(refused.lines[0]!.message).toContain("install `docker-compose`");
    });

    it("rootless on a kernel that keeps ports below 1024 for root refuses the default web port, and a port above it passes", async () => {
      const rootless: Record<string, ExecResult> = {
        ...PODMAN,
        "podman info": { code: 0, out: "5.0.0|true\n", err: "" },
        cat: { code: 0, out: "1024\n", err: "" },
      };
      const m = machine({ programs: rootless });
      const refused = await readiness(podmanHost(), m.probes);
      expect(m.ran).toContain(
        "cat /proc/sys/net/ipv4/ip_unprivileged_port_start",
      );
      expect(refused.lines[0]).toMatchObject({ status: "failed" });
      expect(refused.lines[0]!.message).toContain(
        "a rootless Podman publishes port 80 only when the kernel allows it",
      );
      expect(refused.lines[0]!.message).toContain("`transport.local.port`");
      const moved = HostSpecSchema.parse({
        ...podmanHost(),
        transport: { provider: "local", local: { port: 8080 } },
      });
      const ok = await readiness(moved, machine({ programs: rootless }).probes);
      expect(ok.lines[0]).toMatchObject({
        status: "ok",
        message: "Podman 5.0.0 (rootless) answers, with compose 2.40.0",
      });
      // The kernel lowered the limit: port 80 is allowed to any user.
      const lowered = await readiness(
        podmanHost(),
        machine({
          programs: { ...rootless, cat: { code: 0, out: "0\n", err: "" } },
        }).probes,
      );
      expect(lowered.lines[0]).toMatchObject({ status: "ok" });
    });
  });

  it("an amd64 or arm64 machine is ok: the images are built for both", async () => {
    for (const arch of ["x64", "arm64"]) {
      const r = await readiness(
        dockerHost(),
        machine({ programs: DOCKER, arch }).probes,
      );
      expect(r.lines[1]).toMatchObject({ check: "arch", status: "ok" });
    }
  });

  it("a machine of another processor is a warning: the images are built for amd64 and arm64", async () => {
    const r = await readiness(
      dockerHost(),
      machine({ programs: DOCKER, arch: "riscv64" }).probes,
    );
    expect(r.lines[1]).toMatchObject({ check: "arch", status: "warning" });
    expect(r.lines[1]?.message).toContain("amd64, arm64");
    expect(r.ok).toBe(true);
  });

  it("a connected Tailscale client is ok; one that is not signed in is a warning on a host with no tailnet", async () => {
    const ok = await readiness(
      dockerHost(),
      machine({ programs: DOCKER, tailscale: CONNECTED }).probes,
    );
    expect(ok.lines[2]!.message).toBe(
      "connected as me.example.ts.net, version 1.106.4",
    );
    const out = await readiness(
      dockerHost(),
      machine({
        programs: DOCKER,
        tailscale: {
          run: async (a) =>
            a[0] === "version"
              ? { code: 0, out: "1.106.4", err: "" }
              : { code: 0, out: '{"BackendState":"NeedsLogin"}', err: "" },
        },
      }).probes,
    );
    expect(out.lines[2]).toMatchObject({ status: "warning", required: false });
    expect(out.lines[2]!.message).toContain("not connected (NeedsLogin)");
  });
});

describe("the readiness of a cluster from your kubeconfig, once the kubernetes runtime is built", () => {
  beforeAll(() => {
    mockKubernetesBuilt = true;
  });
  afterAll(() => {
    mockKubernetesBuilt = false;
  });

  const host = (allowExec = false): HostSpec => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-cluster-"));
    const r = initHost({
      dir,
      profile: "kubernetes",
      id: "eks",
      context: "dev",
      zone: "dev.example.com",
      allowExecPlugins: allowExec,
    });
    expect(r.errors).toEqual([]);
    return r.spec!;
  };

  /** A kubeconfig on disk: one context `dev`, its user signing in with a token or a program. */
  const kubeconfig = (user: Record<string, unknown>): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-kube-"));
    const file = path.join(dir, "config");
    fs.writeFileSync(
      file,
      yaml.stringify({
        "current-context": "dev",
        clusters: [{ name: "c", cluster: { server: "https://c.example" } }],
        users: [{ name: "u", user }],
        contexts: [{ name: "dev", context: { cluster: "c", user: "u" } }],
      }),
    );
    return file;
  };

  it("the kubeconfig and its context are what is read: ok, with nothing asked of the cluster or of Docker", async () => {
    const file = kubeconfig({ token: "x" });
    const m = machine({ env: { KUBECONFIG: file } });
    const r = await readiness(host(), m.probes);
    expect(r.profiles).toEqual(["kubernetes"]);
    expect(lines(r)).toEqual(["ok kube", "missing tailscale", "skip secrets"]);
    expect(r.lines[0]).toMatchObject({ required: true });
    expect(r.lines[0]!.message).toBe(`${file} has the context dev`);
    expect(m.ran).toEqual([]);
    expect(m.requests).toEqual([]);
  });

  it("no kubeconfig, a context it lacks, or a user that signs in by running a program is a failed line with the transport's own reason", async () => {
    const none = await readiness(
      host(),
      machine({ env: { KUBECONFIG: "/nonexistent/config" } }).probes,
    );
    expect(none.lines[0]).toMatchObject({ check: "kube", status: "failed" });
    expect(none.lines[0]!.message).toContain(
      "/nonexistent/config (KUBECONFIG) does not exist",
    );
    expect(none.ok).toBe(false);
    const exec = kubeconfig({ exec: { command: "aws" } });
    const refused = await readiness(
      host(),
      machine({ env: { KUBECONFIG: exec } }).probes,
    );
    expect(refused.lines[0]).toMatchObject({ status: "failed" });
    expect(refused.lines[0]!.message).toContain(
      "runs the program `aws` to sign in",
    );
    const allowed = await readiness(
      host(true),
      machine({ env: { KUBECONFIG: exec } }).probes,
    );
    expect(allowed.lines[0]).toMatchObject({ status: "ok" });
    expect(allowed.lines[0]!.message).toContain(
      "whose user may sign in by running a program (`transport.kube.allowExecPlugins`)",
    );
  });
});

describe("the readiness of a cluster host", () => {
  // A cluster from your kubeconfig (`kubernetes`, machine `existing`). Pods on a cluster are not built in this
  // release, so nothing is probed: Docker is not asked of it, and the secret names (which are the runtime's
  // refusal) are not read.
  const cluster = (): HostSpec => {
    // A cluster host has no gateway of its own (the profile's `gateway: no`).
    const { gateway: _gateway, ...base } = dockerHost();
    return HostSpecSchema.parse({
      ...base,
      id: "cluster",
      runtime: "kubernetes",
      transport: { provider: "kube" },
      dns: { ...base.dns, zones: ["example.com"] },
      image: {
        ...base.image,
        namespace: "ghcr.io/acme",
        signedBy: "acme/hq@main",
      },
    });
  };

  it("every check is one optional skip naming why, and the host is ready", async () => {
    const m = machine({
      programs: {
        "docker info": { code: 127, out: "", err: "" },
        "ssh -V": { code: 127, out: "", err: "" },
      },
    });
    const r = await readiness(cluster(), m.probes);
    expect(r.profiles).toEqual(["kubernetes"]);
    expect(lines(r)).toEqual(["skip kube", "skip tailscale", "skip secrets"]);
    for (const l of r.lines) {
      expect(l.required).toBe(false);
      expect(l.message).toMatch(
        /^pods on a cluster \(`runtime: kubernetes`\) are not built in this release/,
      );
    }
    expect(r.ok).toBe(true);
    expect(m.ran).toEqual([]);
    expect(m.requests).toEqual([]);
  });
});

describe("the readiness of a server", () => {
  const ssh = () =>
    loadSpec(path.join(REPO_ROOT, "examples/.hq/hosts/ssh.yml"));

  it("ssh: the client, and one TCP connect to the server's port 22", async () => {
    const m = machine({
      programs: { "ssh -V": { code: 0, out: "", err: "OpenSSH_9.6" } },
      tcp: true,
    });
    const r = await readiness(ssh(), m.probes);
    expect(r.profiles).toEqual(["ssh"]);
    expect(lines(r)).toEqual(["ok ssh", "missing tailscale", "skip secrets"]);
    expect(r.lines[0]!.message).toMatch(/:22 answers$/);
    expect(m.requests).toEqual([]);
  });

  it("a port that never answers fails after the probe's limit, never hangs", async () => {
    const m = machine({
      programs: { "ssh -V": { code: 0, out: "", err: "" } },
      tcp: "hang",
      timeoutMs: 50,
    });
    const r = await readiness(ssh(), m.probes);
    expect(r.lines[0]).toMatchObject({ status: "failed", required: true });
    expect(r.lines[0]!.message).toContain("does not answer in 0.05 s");
    expect(r.ok).toBe(false);
  });

  it("hetzner with a bucket store: the token is not read, so the API is not called", async () => {
    const m = machine({
      programs: { "ssh -V": { code: 0, out: "", err: "" } },
      tailscale: CONNECTED,
    });
    const r = await readiness(
      loadSpec(path.join(REPO_ROOT, "examples/.hq/hosts/acme.yml")),
      m.probes,
    );
    expect(lines(r)).toEqual([
      "ok ssh",
      "ok tailscale",
      "skip secrets",
      "skip provider",
    ]);
    expect(m.requests).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("hetzner with the store in the environment: names checked, one GET of the locations", async () => {
    const spec = HostSpecSchema.parse({
      ...loadSpec(path.join(REPO_ROOT, "examples/.hq/hosts/acme.yml")),
      secrets: { provider: "factory-secrets" },
    });
    const m = machine({
      programs: { "ssh -V": { code: 0, out: "", err: "" } },
      tailscale: CONNECTED,
      env: { FACTORY_SECRETS: JSON.stringify({ hetznerToken: "t0k" }) },
      fetch: () => ({ status: 200, body: "{}" }),
    });
    const r = await readiness(spec, m.probes);
    expect(r.lines.find((l) => l.check === "secrets")).toMatchObject({
      status: "missing",
    });
    expect(r.lines.find((l) => l.check === "provider")).toMatchObject({
      status: "ok",
      message:
        "the Hetzner API accepts `hetznerToken` (a read of its locations)",
    });
    // The one request: a read, never a create.
    expect(m.requests.map((q) => `${q.method} ${q.url}`)).toEqual([
      "GET https://api.hetzner.cloud/v1/locations",
    ]);
    // The token is a header of the request, never a word of a line.
    expect(JSON.stringify(r)).not.toContain("t0k");
    const refused = await readiness(
      spec,
      machine({
        programs: { "ssh -V": { code: 0, out: "", err: "" } },
        tailscale: CONNECTED,
        env: { FACTORY_SECRETS: JSON.stringify({ hetznerToken: "t0k" }) },
        fetch: () => ({ status: 401, body: "" }),
      }).probes,
    );
    expect(refused.lines.find((l) => l.check === "provider")).toMatchObject({
      status: "failed",
    });
  });

  it("aws: GetCallerIdentity with this environment's keys, signed, and nothing else", async () => {
    const spec = loadSpec(path.join(REPO_ROOT, "examples/.hq/hosts/aws.yml"));
    const m = machine({
      programs: { "ssh -V": { code: 0, out: "", err: "" } },
      env: {
        AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "secret-example",
      },
      fetch: () => ({
        status: 200,
        body: "<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>",
      }),
    });
    const r = await readiness(spec, m.probes);
    expect(r.profiles).toEqual(["aws"]);
    expect(r.lines.find((l) => l.check === "provider")).toMatchObject({
      status: "ok",
      message:
        "AWS accepts this environment's AWS keys as account 123456789012 (GetCallerIdentity)",
    });
    const region = spec.machine.aws!.region;
    expect(m.requests.map((q) => `${q.method} ${q.url}`)).toEqual([
      `POST https://sts.${region}.amazonaws.com/`,
    ]);
    expect(m.requests[0]!.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261217\/.*\/sts\/aws4_request/,
    );
    expect(JSON.stringify(r)).not.toContain("secret-example");
    // No keys in the environment: skipped, not guessed.
    const none = await readiness(spec, machine().probes);
    expect(none.lines.find((l) => l.check === "provider")).toMatchObject({
      status: "skip",
    });
  });

  it("never a billed call: every request any profile makes is one of the two free reads", async () => {
    const env = {
      FACTORY_SECRETS: JSON.stringify({ hetznerToken: "t" }),
      AWS_ACCESS_KEY_ID: "A",
      AWS_SECRET_ACCESS_KEY: "B",
    };
    const all: string[] = [];
    for (const file of fs
      .readdirSync(path.join(REPO_ROOT, "examples/.hq/hosts"))
      .map((f) => `examples/.hq/hosts/${f}`)) {
      for (const store of ["as written", "factory-secrets"]) {
        const base = loadSpec(path.join(REPO_ROOT, file));
        const spec =
          store === "as written"
            ? base
            : HostSpecSchema.parse({
                ...base,
                secrets: { provider: "factory-secrets" },
              });
        const m = machine({
          programs: { ...DOCKER, "ssh -V": { code: 0, out: "", err: "" } },
          tailscale: CONNECTED,
          tcp: true,
          env,
          fetch: () => ({ status: 200, body: "" }),
        });
        await readiness(spec, m.probes);
        all.push(
          ...m.requests.map(
            (q) =>
              `${q.method} ${new URL(q.url).host}${new URL(q.url).pathname}`,
          ),
        );
      }
    }
    expect(all.length).toBeGreaterThan(0);
    for (const r of all)
      expect(r).toMatch(
        /^(GET api\.hetzner\.cloud\/v1\/locations|POST sts\.[a-z0-9-]+\.amazonaws\.com\/)$/,
      );
  });
});

const has = (cmd: string) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
const dockerAnswers =
  has("docker") &&
  spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"]).status === 0;

/** On a machine whose Docker answers: the real probes, with every request refused, read it as ready. */
(dockerAnswers ? describe : describe.skip)("on this machine", () => {
  it("a docker host: Docker ok, tailscale as installed here, and no request made", async () => {
    const requests: string[] = [];
    const real = defaultProbes({
      env: process.env,
      tailscale: defaultTailscaleCli(process.env),
      probeTcp: async () => {
        throw new Error("a docker host makes no TCP connect");
      },
    });
    const r = await readiness(dockerHost(), {
      ...real,
      fetch: async (url) => {
        requests.push(url);
        throw new Error("a docker host makes no request");
      },
    });
    expect(r.lines.find((l) => l.check === "engine")).toMatchObject({
      status: "ok",
    });
    const ts = r.lines.find((l) => l.check === "tailscale")!;
    if (has("tailscale")) expect(ts.status).not.toBe("missing");
    else
      expect(ts).toMatchObject({
        status: "missing",
        required: false,
        message: expect.stringMatching(/^not installed on this machine/),
      });
    expect(requests).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe("the real probes", () => {
  it("a program that is not installed is code 127; one that outlives its limit is killed and says so", async () => {
    const p = defaultProbes({
      env: process.env,
      tailscale: NO_CLIENT,
      probeTcp: async () => false,
    });
    expect((await p.exec("no-such-program-hq", [], 5_000)).code).toBe(127);
    const slow = await p.exec("sleep", ["5"], 100);
    expect(slow.timedOut).toBe(true);
    expect((await p.exec("true", [], 5_000)).code).toBe(0);
  });
});
