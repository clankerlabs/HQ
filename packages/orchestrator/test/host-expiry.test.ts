import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.js";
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
} from "../src/host/expiry.js";
import { localRunner } from "../src/transport/local.js";
import { ActionNeededError } from "../src/action-needed.js";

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
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
  } as never);

describe("--ttl", () => {
  it("reads a whole number and one unit", () => {
    expect(parseTtl("45s")).toBe(45);
    expect(parseTtl("90m")).toBe(5400);
    expect(parseTtl("2h")).toBe(7200);
    expect(parseTtl("1d")).toBe(86400);
    expect(parseTtl("7d")).toBe(MAX_TTL_SECONDS);
    expect(DEFAULT_TTL_SECONDS).toBe(14400);
  });

  it.each(["", "2", "h", "0h", "1.5h", "-1h", "2 hours", "1w", "1h30m"])(
    "refuses %j",
    (text) => {
      expect(() => parseTtl(text)).toThrow(ActionNeededError);
      expect(() => parseTtl(text)).toThrow(/--ttl/);
    },
  );

  it("refuses more than seven days, and says what a longer life is", () => {
    expect(() => parseTtl("8d")).toThrow(/more than 7d.*not an ephemeral host/);
    expect(() => parseTtl("169h")).toThrow(/more than 7d/);
  });
});

describe("the status the host prints", () => {
  it("reads each state", () => {
    expect(parseStatus("unarmed\n")).toEqual({ state: "unarmed" });
    expect(parseStatus("armed 2026-12-18T14:03:00Z\n")).toEqual({
      state: "armed",
      expiresAt: "2026-12-18T14:03:00Z",
    });
    expect(parseStatus("noise\nexpired 2026-12-18T14:03:00Z\n")).toEqual({
      state: "expired",
      expiresAt: "2026-12-18T14:03:00Z",
    });
  });

  it("refuses an answer that is none of them", () => {
    expect(() => parseStatus("armed tomorrow")).toThrow(/not a state/);
    expect(() => parseStatus("")).toThrow(/not a state/);
  });
});

describe("the scripts, as text", () => {
  it("arm: writes the moment from the host's own clock, then a timer of its own session", () => {
    const script = armScript(specOf(), 7200);
    expect(script).toContain("+ 7200 ))");
    expect(script).toContain("setsid sh -c");
    expect(script).toContain("flock");
    // The runner's end-of-job cleanup finds processes by this variable: the timer starts without it.
    expect(script).toContain("env -u RUNNER_TRACKING_ID setsid sh -c");
    expect(script).toContain(expiryDir(specOf()));
    // The program is an argument of the timer, not a file: no host file for it.
    expect(script).not.toMatch(/cat > /);
  });

  it("timer: sweeps the scratch of `pod run`, then stops (never removes) the host's containers", () => {
    const timer = timerScript(specOf());
    expect(timer).toContain("label=hq.host=$host");
    expect(timer).toContain('.runs"');
    expect(timer).toContain("docker stop -t 10");
    expect(timer).not.toMatch(/docker (rm|volume|image)/);
    expect(timer.indexOf("rm -rf")).toBeLessThan(timer.indexOf("docker stop"));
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
    root = fs.mkdtempSync(path.join(os.tmpdir(), "expiry-"));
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
    expect(
      await until(
        () =>
          fs.existsSync(path.join(root, "job.out")) &&
          fs.readFileSync(path.join(root, "job.out"), "utf8").includes("armed"),
        10_000,
      ),
    ).toBe(true);
    process.kill(-job.pid!, "SIGKILL");
    expect(
      await until(
        () => spawnSync("kill", ["-0", String(job.pid)]).status !== 0,
        5000,
      ),
    ).toBe(true);

    // The job is gone; the host is not stopped yet, and a timer is waiting.
    expect(fs.readFileSync(stateFile(), "utf8").trim()).toBe("armed");
    expect(calls().some((c) => c.startsWith("stop"))).toBe(false);

    // At the TTL the timer stops what is on the host, whoever is left to ask.
    expect(
      await until(
        () =>
          fs.existsSync(stateFile()) &&
          fs.readFileSync(stateFile(), "utf8").trim() === "expired",
        20_000,
      ),
    ).toBe(true);
    const seen = calls();
    expect(seen).toContain("exec -u 0 pod1 rm -rf -- /home/developer/.runs");
    expect(seen.some((c) => /^stop -t 10 .*pod1/.test(c))).toBe(true);
    expect(seen.some((c) => /^stop -t 10 .*traefik/.test(c))).toBe(true);
    // The scratch of the runs went before the containers did.
    expect(seen.findIndex((c) => c.startsWith("exec -u 0 pod1"))).toBeLessThan(
      seen.findIndex((c) => c.startsWith("stop")),
    );
    // Stopped, never removed.
    expect(seen.some((c) => /^(rm|volume|network|image)\b/.test(c))).toBe(
      false,
    );
    const status = await readExpiry(spec, deps());
    expect(status.state).toBe("expired");
    expect(fs.readFileSync(path.join(expiryDir(spec), "log"), "utf8")).toMatch(
      /stopped: .*pod1/,
    );
  }, 60_000);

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
    expect(armed.stdout).toMatch(/^armed /);
    expect(await until(() => /timer started/.test(readLog()), 10_000)).toBe(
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
    expect(fs.existsSync(`/proc/${pid}`)).toBe(true);
    expect(environ(pid)).not.toContain("RUNNER_TRACKING_ID");
    // No process under the timer (its `sleep`) carries it either.
    const found = fs
      .readdirSync("/proc")
      .filter((p) => /^\d+$/.test(p) && environ(p).includes(tracking));
    expect(found).not.toContain(pid);
    const children = spawnSync("pgrep", ["-P", pid], { encoding: "utf8" })
      .stdout.split("\n")
      .filter(Boolean);
    for (const c of children) expect(found).not.toContain(c);
    await disarmExpiry(spec, deps());
  }, 30_000);

  it("arming says when, and `host down` ends it: the timer stops without touching a container", async () => {
    const armed = await armExpiry(spec, deps(), 3600);
    expect(armed.expiresAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(await readExpiry(spec, deps())).toEqual({
      state: "armed",
      expiresAt: armed.expiresAt,
    });
    await disarmExpiry(spec, deps());
    expect(await readExpiry(spec, deps())).toEqual({ state: "unarmed" });
    // The timer reads the folder every few seconds and ends when `expires_at` is gone.
    expect(await until(() => /disarmed/.test(readLog()), 30_000)).toBe(true);
    expect(calls().some((c) => c.startsWith("stop"))).toBe(false);
    // Disarming a host that was never armed is nothing.
    await disarmExpiry(spec, deps());
  }, 60_000);

  it("arming again moves the moment and starts no second timer", async () => {
    await armExpiry(spec, deps(), 3600);
    const first = (await readExpiry(spec, deps())) as { expiresAt: string };
    await armExpiry(spec, deps(), 7200);
    const second = (await readExpiry(spec, deps())) as { expiresAt: string };
    expect(Date.parse(second.expiresAt)).toBeGreaterThan(
      Date.parse(first.expiresAt) + 3000_000,
    );
    await sleep(500);
    expect((readLog().match(/timer started/g) ?? []).length).toBe(1);
    await disarmExpiry(spec, deps());
  }, 30_000);

  it("a host armed again after it expired is armed again", async () => {
    await armExpiry(spec, deps(), 2);
    expect(
      await until(
        () =>
          fs.existsSync(stateFile()) &&
          fs.readFileSync(stateFile(), "utf8").trim() === "expired",
        20_000,
      ),
    ).toBe(true);
    fs.rmSync(path.join(root, "stopped"), { force: true });
    await armExpiry(spec, deps(), 3600);
    expect((await readExpiry(spec, deps())).state).toBe("armed");
    await disarmExpiry(spec, deps());
  }, 40_000);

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
      secrets: { provider: "orchestrator" },
      state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    } as never);
    const saved = process.env.XDG_DATA_HOME;

    beforeEach(() => {
      data = fs.mkdtempSync(path.join(os.tmpdir(), "expiry-real-"));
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
      expect(run.status).toBe(0);
      const running = () =>
        spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", name], {
          encoding: "utf8",
        }).stdout.trim() === "true";
      expect(running()).toBe(true);

      await armExpiry(spec, { ssh: localRunner, log: () => {} }, 3);
      expect(running()).toBe(true);
      const state = path.join(expiryDir(spec), "state");
      expect(
        await until(
          () =>
            fs.existsSync(state) &&
            fs.readFileSync(state, "utf8").trim() === "expired",
          60_000,
        ),
      ).toBe(true);
      expect(running()).toBe(false);
      // Stopped, still there.
      expect(
        spawnSync("docker", ["inspect", name], { stdio: "ignore" }).status,
      ).toBe(0);
      expect(
        fs.readFileSync(path.join(expiryDir(spec), "log"), "utf8"),
      ).toMatch(/removed \/home\/developer\/\.runs in /);
    }, 120_000);
  },
);
