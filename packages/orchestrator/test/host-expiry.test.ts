import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import {
  DEFAULT_TTL_SECONDS,
  MAX_TTL_SECONDS,
  armExpiry,
  armScript,
  disarmExpiry,
  expiryDir,
  parseStatus,
  parseTtl,
  readExpiry,
  timerScript,
} from "../src/host/expiry.ts";
import { localRunner } from "../src/transport/local.ts";
import { ActionNeededError } from "../src/shared/action-needed.ts";

/**
 * A host that should not outlive its run carries its own end: `host up --ephemeral --ttl` writes
 * `expires_at` and starts a timer ON THE MACHINE that is not a child of the job. These tests run the
 * real scripts through the real local transport, with a `docker` program of the test's own first on the
 * PATH, so what is proved is the timer: a job that is killed does not leave the host running.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(100);
  }
  return cond();
}

const specOf = (): HostSpec =>
  HostSpecSchema.parse({
    id: "ci",
    namePrefix: "ci",
    machine: { provider: "existing" },
    runtime: "compose",
    transport: { provider: "local" },
    ingress: { provider: "none" },
    access: { provider: "none" },
    image: { namespace: "localhost/hq" },
    secrets: { provider: "orchestrator" },
    state: { backend: "file" },
  } as never);

describe("--ttl", () => {
  it("reads a whole number and one unit", () => {
    assert.equal(parseTtl("45s"), 45);
    assert.equal(parseTtl("90m"), 5400);
    assert.equal(parseTtl("2h"), 7200);
    assert.equal(parseTtl("1d"), 86400);
    assert.equal(parseTtl("7d"), MAX_TTL_SECONDS);
    assert.equal(DEFAULT_TTL_SECONDS, 14400);
  });

  for (const text of [
    "",
    "2",
    "h",
    "0h",
    "1.5h",
    "-1h",
    "2 hours",
    "1w",
    "1h30m",
  ])
    it(`refuses ${JSON.stringify(text)}`, () => {
      assert.throws(() => parseTtl(text), ActionNeededError);
      assert.throws(() => parseTtl(text), { message: /--ttl/ });
    });

  it("refuses more than seven days, and says what a longer life is", () => {
    assert.throws(() => parseTtl("8d"), {
      message: /more than 7d.*not an ephemeral host/,
    });
    assert.throws(() => parseTtl("169h"), { message: /more than 7d/ });
  });
});

describe("the status the host prints", () => {
  it("reads each state", () => {
    assert.deepEqual(parseStatus("unarmed\n"), { state: "unarmed" });
    assert.deepEqual(parseStatus("armed 2026-12-18T14:03:00Z\n"), {
      state: "armed",
      expiresAt: "2026-12-18T14:03:00Z",
    });
    assert.deepEqual(parseStatus("noise\nexpired 2026-12-18T14:03:00Z\n"), {
      state: "expired",
      expiresAt: "2026-12-18T14:03:00Z",
    });
  });

  it("refuses an answer that is none of them", () => {
    assert.throws(() => parseStatus("armed tomorrow"), {
      message: /not a state/,
    });
    assert.throws(() => parseStatus(""), { message: /not a state/ });
  });
});

describe("the scripts, as text", () => {
  it("arm: writes the moment from the host's own clock, then a timer of its own session", () => {
    const script = armScript(specOf(), 7200);
    assert.ok(script.includes("+ 7200 ))"), script);
    assert.ok(script.includes("setsid sh -c"), script);
    assert.ok(script.includes("flock"), script);
    // The runner's end-of-job cleanup finds processes by this variable: the timer starts without it.
    assert.ok(
      script.includes("env -u RUNNER_TRACKING_ID setsid sh -c"),
      script,
    );
    assert.ok(script.includes(expiryDir(specOf())), script);
    // The program is an argument of the timer, not a file: no host file for it.
    assert.doesNotMatch(script, /cat > /);
  });

  it("timer: sweeps the scratch of `pod run`, then stops (never removes) the host's containers", () => {
    const timer = timerScript(specOf());
    assert.ok(timer.includes("label=hq.host=$host"), timer);
    assert.ok(timer.includes('.runs"'), timer);
    assert.ok(timer.includes("docker stop -t 10"), timer);
    assert.doesNotMatch(timer, /docker (rm|volume|image)/);
    assert.ok(timer.indexOf("rm -rf") < timer.indexOf("docker stop"));
  });
});

describe("a host that stops itself", () => {
  let root: string;
  let bin: string;
  let data: string;
  let spec: HostSpec;
  const env = { ...process.env };
  const calls = () => {
    try {
      return fs
        .readFileSync(path.join(root, "calls"), "utf8")
        .trim()
        .split("\n");
    } catch {
      return [];
    }
  };

  beforeEach(() => {
    root = tempDir("expiry-");
    bin = path.join(root, "bin");
    data = path.join(root, "data");
    fs.mkdirSync(bin);
    // A `docker` that knows two containers of host `ci`, a Traefik and one pod, and records every call.
    fs.writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/bash
echo "$*" >> "${root}/calls"
case "$1" in
  info) exit 0 ;;
  ps)
    case "$*" in
      *label=hq.host=ci*) [ -f "${root}/stopped" ] || echo traefik ;;
      *working_dir*) [ -f "${root}/stopped" ] || printf '%s\\t%s\\n' "${data}/hq/hosts/ci/containers/dev-al" pod1 ;;
    esac ;;
  inspect)
    case "$4" in
      pod1) echo /home/developer/web ;;
      *) echo ;;
    esac ;;
  exec) exit 0 ;;
  stop) touch "${root}/stopped"; exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}:${env.PATH}`;
    process.env.XDG_DATA_HOME = data;
    spec = specOf();
  });

  afterEach(() => {
    process.env.PATH = env.PATH;
    if (env.XDG_DATA_HOME === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = env.XDG_DATA_HOME;
    // Whatever timer is left (a failed test) ends with its folder: no expires_at, no timer.
    fs.rmSync(path.join(data, "hq", "hosts", "ci", "expiry", "expires_at"), {
      force: true,
    });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const deps = () => ({ ssh: localRunner, log: () => {} });
  const stateFile = () => path.join(expiryDir(spec), "state");

  it("a killed CI job's host stops itself at the TTL", async () => {
    // The job: a process group of its own that arms the host and then runs for an hour. It is killed
    // right after the arming, the way a cancelled or crashed CI job is.
    const armFile = path.join(root, "arm.sh");
    fs.writeFileSync(armFile, armScript(spec, 3));
    const job = spawn(
      "bash",
      ["-c", `bash ${armFile} > ${root}/job.out; sleep 3600`],
      {
        detached: true,
        env: process.env,
        stdio: "ignore",
      },
    );
    assert.equal(
      await until(
        () =>
          fs.existsSync(path.join(root, "job.out")) &&
          fs.readFileSync(path.join(root, "job.out"), "utf8").includes("armed"),
        10_000,
      ),
      true,
    );
    process.kill(-job.pid!, "SIGKILL");
    assert.equal(
      await until(
        () => spawnSync("kill", ["-0", String(job.pid)]).status !== 0,
        5000,
      ),
      true,
    );

    // The job is gone; the host is not stopped yet, and a timer is waiting.
    assert.equal(fs.readFileSync(stateFile(), "utf8").trim(), "armed");
    assert.equal(
      calls().some((c) => c.startsWith("stop")),
      false,
    );

    // At the TTL the timer stops what is on the host, whoever is left to ask.
    assert.equal(
      await until(
        () =>
          fs.existsSync(stateFile()) &&
          fs.readFileSync(stateFile(), "utf8").trim() === "expired",
        20_000,
      ),
      true,
    );
    const seen = calls();
    assert.ok(seen.includes("exec -u 0 pod1 rm -rf -- /home/developer/.runs"));
    assert.equal(
      seen.some((c) => /^stop -t 10 .*pod1/.test(c)),
      true,
    );
    assert.equal(
      seen.some((c) => /^stop -t 10 .*traefik/.test(c)),
      true,
    );
    // The scratch of the runs went before the containers did.
    assert.ok(
      seen.findIndex((c) => c.startsWith("exec -u 0 pod1")) <
        seen.findIndex((c) => c.startsWith("stop")),
    );
    // Stopped, never removed.
    assert.equal(
      seen.some((c) => /^(rm|volume|network|image)\b/.test(c)),
      false,
    );
    const status = await readExpiry(spec, deps());
    assert.equal(status.state, "expired");
    assert.match(
      fs.readFileSync(path.join(expiryDir(spec), "log"), "utf8"),
      /stopped: .*pod1/,
    );
  });

  it("the timer is not one of the processes a runner's end-of-job cleanup finds", async () => {
    // A GitHub Actions runner ends, at the end of a job, every process whose environment holds the job's
    // RUNNER_TRACKING_ID (read from /proc/<pid>/environ). Arm under such a job and look the way it looks.
    const tracking = `github_${process.pid}_${Date.now()}`;
    const armFile = path.join(root, "arm.sh");
    fs.writeFileSync(armFile, armScript(spec, 3600));
    const armed = spawnSync("bash", [armFile], {
      env: { ...process.env, RUNNER_TRACKING_ID: tracking },
      encoding: "utf8",
    });
    assert.match(armed.stdout, /^armed /);
    assert.equal(
      await until(() => /timer started/.test(readLog()), 10_000),
      true,
    );
    const pid = /timer started \(pid (\d+)\)/.exec(readLog())![1]!;
    const environ = (p: string) => {
      try {
        return fs.readFileSync(`/proc/${p}/environ`, "utf8");
      } catch {
        return "";
      }
    };
    // The timer is alive, and its environment does not name the job.
    assert.equal(fs.existsSync(`/proc/${pid}`), true);
    assert.ok(!environ(pid).includes("RUNNER_TRACKING_ID"));
    // No process under the timer (its `sleep`) carries it either.
    const found = fs
      .readdirSync("/proc")
      .filter((p) => /^\d+$/.test(p) && environ(p).includes(tracking));
    assert.ok(!found.includes(pid));
    const children = spawnSync("pgrep", ["-P", pid], { encoding: "utf8" })
      .stdout.split("\n")
      .filter(Boolean);
    for (const c of children) assert.ok(!found.includes(c));
    await disarmExpiry(spec, deps());
  });

  it("arming says when, and `host down` ends it: the timer stops without touching a container", async () => {
    const armed = await armExpiry(spec, deps(), 3600);
    assert.match(armed.expiresAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.deepEqual(await readExpiry(spec, deps()), {
      state: "armed",
      expiresAt: armed.expiresAt,
    });
    await disarmExpiry(spec, deps());
    assert.deepEqual(await readExpiry(spec, deps()), { state: "unarmed" });
    // The timer reads the folder every few seconds and ends when `expires_at` is gone.
    assert.equal(await until(() => /disarmed/.test(readLog()), 30_000), true);
    assert.equal(
      calls().some((c) => c.startsWith("stop")),
      false,
    );
    // Disarming a host that was never armed is nothing.
    await disarmExpiry(spec, deps());
  });

  it("arming again moves the moment and starts no second timer", async () => {
    await armExpiry(spec, deps(), 3600);
    const first = (await readExpiry(spec, deps())) as { expiresAt: string };
    await armExpiry(spec, deps(), 7200);
    const second = (await readExpiry(spec, deps())) as { expiresAt: string };
    assert.ok(
      Date.parse(second.expiresAt) > Date.parse(first.expiresAt) + 3000_000,
    );
    await sleep(500);
    assert.equal((readLog().match(/timer started/g) ?? []).length, 1);
    await disarmExpiry(spec, deps());
  });

  it("a host armed again after it expired is armed again", async () => {
    await armExpiry(spec, deps(), 2);
    assert.equal(
      await until(
        () =>
          fs.existsSync(stateFile()) &&
          fs.readFileSync(stateFile(), "utf8").trim() === "expired",
        20_000,
      ),
      true,
    );
    fs.rmSync(path.join(root, "stopped"), { force: true });
    await armExpiry(spec, deps(), 3600);
    assert.equal((await readExpiry(spec, deps())).state, "armed");
    await disarmExpiry(spec, deps());
  });

  function readLog(): string {
    try {
      return fs.readFileSync(path.join(expiryDir(spec), "log"), "utf8");
    } catch {
      return "";
    }
  }
});

/**
 * The same timer against a real container engine, when the machine has one and an image of `debian:bookworm-slim`
 * already (nothing is pulled): a labelled container is stopped at the moment, its `.runs` is removed first, and
 * the container itself, stopped, is not removed.
 */
const realDocker = (() => {
  const info = spawnSync("docker", ["info"], { stdio: "ignore" });
  if (info.status !== 0) return false;
  return (
    spawnSync("docker", ["image", "inspect", "debian:bookworm-slim"], {
      stdio: "ignore",
    }).status === 0
  );
})();

(realDocker ? describe : describe.skip)(
  "the timer on a real container engine",
  () => {
    const name = `hq-expiry-test-${process.pid}`;
    let data: string;
    const spec = HostSpecSchema.parse({
      id: "ci-real",
      namePrefix: "ci",
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local" },
      ingress: { provider: "none" },
      access: { provider: "none" },
      image: { namespace: "localhost/hq" },
      secrets: { provider: "orchestrator" },
      state: { backend: "file" },
    } as never);
    const saved = process.env.XDG_DATA_HOME;

    beforeEach(() => {
      data = tempDir("expiry-real-");
      process.env.XDG_DATA_HOME = data;
    });

    afterEach(() => {
      fs.rmSync(path.join(expiryDir(spec), "expires_at"), { force: true });
      spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
      if (saved === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = saved;
      fs.rmSync(data, { recursive: true, force: true });
    });

    it("stops the labelled container at the moment, sweeps its `.runs` first, and removes nothing", async () => {
      const run = spawnSync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          name,
          "--label",
          "hq.host=ci-real",
          "-w",
          "/home/developer/web",
          "debian:bookworm-slim",
          "sh",
          "-c",
          "mkdir -p /home/developer/web /home/developer/.runs && cd /home/developer/web && sleep 600",
        ],
        { encoding: "utf8" },
      );
      assert.equal(run.status, 0);
      const running = () =>
        spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", name], {
          encoding: "utf8",
        }).stdout.trim() === "true";
      assert.equal(running(), true);

      await armExpiry(spec, { ssh: localRunner, log: () => {} }, 3);
      assert.equal(running(), true);
      const state = path.join(expiryDir(spec), "state");
      assert.equal(
        await until(
          () =>
            fs.existsSync(state) &&
            fs.readFileSync(state, "utf8").trim() === "expired",
          60_000,
        ),
        true,
      );
      assert.equal(running(), false);
      // Stopped, still there.
      assert.equal(
        spawnSync("docker", ["inspect", name], { stdio: "ignore" }).status,
        0,
      );
      assert.match(
        fs.readFileSync(path.join(expiryDir(spec), "log"), "utf8"),
        /removed \/home\/developer\/\.runs in /,
      );
    });
  },
);
