import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { initHost } from "../src/init/init-host.ts";
import { infoFormat } from "../src/runtime/compose/engine.ts";
import {
  defaultProbes,
  readiness,
  renderReadiness,
  type ExecResult,
  type ReadinessProbes,
} from "../src/doctor/readiness.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { defaultTailscaleCli, type TailscaleCli } from "../src/host/tailnet.ts";
import { loadSpec, REPO_ROOT } from "./helpers/specs.ts";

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
        ? new Promise((answer) => setTimeout(answer, 2_000, true))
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
  const dir = tempDir("readiness-");
  const r = initHost({ dir, profile: "docker", gateway });
  assert.equal(r.ok, true);
  return r.spec!;
}

const lines = (r: { lines: { check: string; status: string }[] }) =>
  r.lines.map((l) => `${l.status} ${l.check}`);

describe("the readiness of a docker host", () => {
  it("Docker answers and there is no Tailscale: ready, with tailscale missing and optional", async () => {
    const m = machine({ programs: DOCKER });
    const r = await readiness(dockerHost(true), m.probes);
    assert.deepEqual(r.profiles, ["docker"]);
    assert.deepEqual(lines(r), [
      "ok engine",
      "ok arch",
      "missing tailscale",
      "skip secrets",
    ]);
    assert.equal(r.ok, true);
    const text = renderReadiness(r);
    assert.ok(text.includes("readiness of host local (profile docker):"), text);
    assert.ok(
      text.includes(
        "ok       engine: Docker 29.1.0 answers, with compose 2.40.0",
      ),
      text,
    );
    assert.match(
      text,
      /^missing {2}tailscale: not installed on this machine \(optional: host local has no tailnet/m,
    );
    assert.match(
      text,
      /^skip {5}secrets: the host reads 3: gatewayAppId, gatewayAppPrivateKey, gatewayBridgeSecret\. /m,
    );
    // Nothing but the two programs: no request, no TCP connect.
    assert.deepEqual(m.ran, [
      `docker info --format ${infoFormat("docker")}`,
      "docker compose version --short",
    ]);
    assert.deepEqual(m.requests, []);
  });

  it("a host with no gateway reads no stored secret: its secrets line is ok", async () => {
    const r = await readiness(
      dockerHost(),
      machine({ programs: DOCKER }).probes,
    );
    assert.deepEqual(lines(r), [
      "ok engine",
      "ok arch",
      "missing tailscale",
      "ok secrets",
    ]);
    assert.match(
      renderReadiness(r),
      /^ok {7}secrets: the host reads no stored secret/m,
    );
  });

  it("no docker command, or one that cannot reach the engine, is not ready", async () => {
    const none = await readiness(dockerHost(), machine().probes);
    assert.equal(none.ok, false);
    assertParts(none.lines[0], {
      check: "engine",
      status: "missing",
      required: true,
    });
    assert.ok(none.lines[0]!.message.includes("no `docker` command"));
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
    assertParts(denied.lines[0], { status: "failed" });
    assert.ok(denied.lines[0]!.message.includes("permission denied"));
    const noCompose = await readiness(
      dockerHost(),
      machine({ programs: { "docker info": DOCKER["docker info"]! } }).probes,
    );
    assertParts(noCompose.lines[0], { status: "missing" });
    assert.ok(noCompose.lines[0]!.message.includes("no compose plugin"));
    const late = await readiness(
      dockerHost(),
      machine({
        programs: {
          "docker info": { code: 1, out: "", err: "", timedOut: true },
        },
      }).probes,
    );
    assert.ok(late.lines[0]!.message.includes("did not answer in 10 s"));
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
    assert.equal((await readiness(spec, m.probes)).lines[0]!.status, "ok");
    assert.equal(
      m.ran[0],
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
      assertParts(r.lines[0], {
        check: "engine",
        status: "ok",
        message: "Podman 4.9.3 answers, with compose 2.40.0",
      });
      assert.deepEqual(
        m.ran.filter((l) => l.startsWith("docker ")),
        [],
      );
      assert.deepEqual(m.ran.slice(0, 2), [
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
      assert.equal(r.ok, false);
      assertParts(r.lines[0], { status: "missing" });
      assert.equal(
        r.lines[0]!.message,
        "no `podman` command on this machine, which has `docker`: set `containerEngine: docker` in the host spec, or install Podman",
      );
      const neither = await readiness(podmanHost(), machine().probes);
      assert.equal(
        neither.lines[0]!.message,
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
      assertParts(r.lines[0], { status: "failed" });
      assert.ok(r.lines[0]!.message.includes("older than 4.9"));
    });

    it("no compose provider is its own refusal", async () => {
      const r = await readiness(
        podmanHost(),
        machine({ programs: { "podman info": PODMAN["podman info"]! } }).probes,
      );
      assertParts(r.lines[0], { status: "missing" });
      assert.ok(r.lines[0]!.message.includes("no compose provider"));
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
      assertParts(refused.lines[0], { status: "failed" });
      assert.ok(refused.lines[0]!.message.includes("podman.socket"));
      const listening = await readiness(
        podmanHost(),
        machine({
          programs: {
            ...PODMAN,
            "podman info": { code: 0, out: "5.0.0|false|true\n", err: "" },
          },
        }).probes,
      );
      assertParts(listening.lines[0], { status: "ok" });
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
      assert.equal(refused.ok, false);
      assertParts(refused.lines[0], { status: "failed" });
      assert.ok(refused.lines[0]!.message.includes("runs `podman-compose`"));
      assert.ok(refused.lines[0]!.message.includes("install `docker-compose`"));
    });

    it("rootless on a kernel that keeps ports below 1024 for root refuses the default web port, and a port above it passes", async () => {
      const rootless: Record<string, ExecResult> = {
        ...PODMAN,
        "podman info": { code: 0, out: "5.0.0|true\n", err: "" },
        cat: { code: 0, out: "1024\n", err: "" },
      };
      const m = machine({ programs: rootless });
      const refused = await readiness(podmanHost(), m.probes);
      assert.ok(
        m.ran.includes("cat /proc/sys/net/ipv4/ip_unprivileged_port_start"),
      );
      assertParts(refused.lines[0], { status: "failed" });
      assert.ok(
        refused.lines[0]!.message.includes(
          "a rootless Podman publishes port 80 only when the kernel allows it",
        ),
      );
      assert.ok(refused.lines[0]!.message.includes("`transport.local.port`"));
      const moved = HostSpecSchema.parse({
        ...podmanHost(),
        transport: { provider: "local", local: { port: 8080 } },
      });
      const ok = await readiness(moved, machine({ programs: rootless }).probes);
      assertParts(ok.lines[0], {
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
      assertParts(lowered.lines[0], { status: "ok" });
    });
  });

  it("an amd64 or arm64 machine is ok: the images are built for both", async () => {
    for (const arch of ["x64", "arm64"]) {
      const r = await readiness(
        dockerHost(),
        machine({ programs: DOCKER, arch }).probes,
      );
      assertParts(r.lines[1], {
        check: "arch",
        status: "ok",
      });
    }
  });

  it("a machine of another processor is a warning: the images are built for amd64 and arm64", async () => {
    const r = await readiness(
      dockerHost(),
      machine({ programs: DOCKER, arch: "riscv64" }).probes,
    );
    assertParts(r.lines[1], {
      check: "arch",
      status: "warning",
    });
    assert.ok(r.lines[1]?.message?.includes("amd64, arm64"));
    assert.equal(r.ok, true);
  });

  it("a connected Tailscale client is ok; one that is not signed in is a warning on a host with no tailnet", async () => {
    const ok = await readiness(
      dockerHost(),
      machine({ programs: DOCKER, tailscale: CONNECTED }).probes,
    );
    assert.equal(
      ok.lines[2]!.message,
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
    assertParts(out.lines[2], {
      status: "warning",
      required: false,
    });
    assert.ok(out.lines[2]!.message.includes("not connected (NeedsLogin)"));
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
    assert.deepEqual(r.profiles, ["ssh"]);
    assert.deepEqual(lines(r), ["ok ssh", "missing tailscale", "skip secrets"]);
    assert.match(r.lines[0]!.message, /:22 answers$/);
    assert.deepEqual(m.requests, []);
  });

  it("a port that never answers fails after the probe's limit, never hangs", async () => {
    const m = machine({
      programs: { "ssh -V": { code: 0, out: "", err: "" } },
      tcp: "hang",
      timeoutMs: 50,
    });
    const r = await readiness(ssh(), m.probes);
    assertParts(r.lines[0], {
      status: "failed",
      required: true,
    });
    assert.ok(r.lines[0]!.message.includes("does not answer in 0.05 s"));
    assert.equal(r.ok, false);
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
    assert.deepEqual(lines(r), [
      "ok ssh",
      "ok tailscale",
      "skip secrets",
      "skip provider",
    ]);
    assert.deepEqual(m.requests, []);
    assert.equal(r.ok, true);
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
    assertParts(
      r.lines.find((l) => l.check === "secrets"),
      {
        status: "missing",
      },
    );
    assertParts(
      r.lines.find((l) => l.check === "provider"),
      {
        status: "ok",
        message:
          "the Hetzner API accepts `hetznerToken` (a read of its locations)",
      },
    );
    // The one request: a read, never a create.
    assert.deepEqual(
      m.requests.map((q) => `${q.method} ${q.url}`),
      ["GET https://api.hetzner.cloud/v1/locations"],
    );
    // The token is a header of the request, never a word of a line.
    assert.ok(!JSON.stringify(r).includes("t0k"));
    const refused = await readiness(
      spec,
      machine({
        programs: { "ssh -V": { code: 0, out: "", err: "" } },
        tailscale: CONNECTED,
        env: { FACTORY_SECRETS: JSON.stringify({ hetznerToken: "t0k" }) },
        fetch: () => ({ status: 401, body: "" }),
      }).probes,
    );
    assertParts(
      refused.lines.find((l) => l.check === "provider"),
      {
        status: "failed",
      },
    );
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
    assert.deepEqual(r.profiles, ["aws"]);
    assertParts(
      r.lines.find((l) => l.check === "provider"),
      {
        status: "ok",
        message:
          "AWS accepts this environment's AWS keys as account 123456789012 (GetCallerIdentity)",
      },
    );
    const region = spec.machine.aws!.region;
    assert.deepEqual(
      m.requests.map((q) => `${q.method} ${q.url}`),
      [`POST https://sts.${region}.amazonaws.com/`],
    );
    assert.match(
      m.requests[0]!.headers.authorization!,
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261217\/.*\/sts\/aws4_request/,
    );
    assert.ok(!JSON.stringify(r).includes("secret-example"));
    // No keys in the environment: skipped, not guessed.
    const none = await readiness(spec, machine().probes);
    assertParts(
      none.lines.find((l) => l.check === "provider"),
      {
        status: "skip",
      },
    );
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
    assert.ok(all.length > 0);
    for (const r of all)
      assert.match(
        r,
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
    assertParts(
      r.lines.find((l) => l.check === "engine"),
      {
        status: "ok",
      },
    );
    const ts = r.lines.find((l) => l.check === "tailscale")!;
    if (has("tailscale")) assert.notEqual(ts.status, "missing");
    else assertParts(ts, { status: "missing", required: false });
    assert.match(ts.message, /^not installed on this machine/);
    assert.deepEqual(requests, []);
    assert.equal(r.ok, true);
  });
});

describe("the real probes", () => {
  it("a program that is not installed is code 127; one that outlives its limit is killed and says so", async () => {
    const p = defaultProbes({
      env: process.env,
      tailscale: NO_CLIENT,
      probeTcp: async () => false,
    });
    assert.equal((await p.exec("no-such-program-hq", [], 5_000)).code, 127);
    const slow = await p.exec("sleep", ["5"], 100);
    assert.equal(slow.timedOut, true);
    assert.equal((await p.exec("true", [], 5_000)).code, 0);
  });
});
