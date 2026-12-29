import { describe, it, expect } from "@jest/globals";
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
