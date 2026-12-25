import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FleetSchema, type PodSleep } from "../../src/schema/fleet.js";
import { podPaths } from "../../src/container/layout.js";
import {
  parseSleepReport,
  podSleepAnswer,
  podSleepScript,
  releaseLine,
  sleepInstallScript,
  sleepProgram,
  sleepRefusal,
  sleepRemoveScript,
  wakeLine,
} from "../../src/container/sleep.js";
import { freshSpec } from "../helpers/specs.js";

/**
 * `sync.sleep`: the host's own program (host/pod-sleep.sh) run for real, against a `docker` that answers from
 * files and a kernel (`/proc`, the cgroup counters) made of files, so what counts as "in use" is decided here
 * and not by the machine the test runs on.
 */

const REPOS = [
  {
    url: "https://github.com/acme/web",
    ref: "main",
    access: { github: { users: ["alice"] } },
  },
];

const sleepOf = (over: Record<string, unknown> = {}): PodSleep =>
  FleetSchema.parse({ version: 1, repos: REPOS, sync: { sleep: over } }).sync
    .sleep!;

const problems = (over: Record<string, unknown>): string =>
  FleetSchema.safeParse({ version: 1, repos: REPOS, sync: { sleep: over } })
    .error?.issues.map((i) => i.message)
    .join("\n") ?? "";

describe("sync.sleep in the fleet file", () => {
  it("is absent unless the fleet sets it, and then pods sleep, with no other setting", () => {
    expect(
      FleetSchema.parse({ version: 1, repos: REPOS }).sync.sleep,
    ).toBeUndefined();
    expect(sleepOf()).toEqual({
      afterMinutes: 60,
      mode: "stop",
      wakeOnSsh: true,
      stopServer: false,
    });
  });

  it("refuses what could not work: a server that stops with nobody asleep, or before its own schedule", () => {
    expect(problems({ stopServer: true, mode: "watch" })).toMatch(
      /needs `mode: stop`/,
    );
    expect(
      problems({ stopServer: true, mode: "stop", wake: { at: "08:30" } }),
    ).toMatch(/a stopped one wakes nobody/);
    expect(problems({ wake: { at: "8:30" } })).toMatch(/a time such as/);
    expect(
      problems({ wake: { at: "08:30", timezone: "Mars/Base; rm" } }),
    ).toMatch(/a time zone such as/);
  });
});

describe("the scripts the engine sends", () => {
  const spec = freshSpec();
  const paths = podPaths(spec, "dev-alice");

  it("parse as shell, and carry the fleet's settings", () => {
    const sleep = sleepOf({
      afterMinutes: 30,
      mode: "stop",
      wake: { at: "08:30", timezone: "America/Sao_Paulo" },
    });
    for (const script of [
      sleepProgram(spec, sleep),
      sleepInstallScript(spec, sleep),
      sleepRemoveScript(spec),
      podSleepScript(paths, "dev-alice", { verb: "keep-awake", seconds: 60 }),
      releaseLine(paths, "dev-alice"),
      wakeLine(paths, "dev-alice", "sync"),
    ]) {
      const r = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
    }
    const text = sleepProgram(spec, sleep);
    expect(text).toContain("SLEEP_AFTER=1800");
    expect(text).toContain("SLEEP_MODE=stop");
    expect(text).toContain("SLEEP_START='08:30'");
    expect(text).toContain("SLEEP_SERVER=0");
  });

  it("wakes every pod before the program goes", () => {
    const text = sleepRemoveScript(spec);
    expect(text.indexOf(" off\n")).toBeGreaterThan(-1);
    expect(text.indexOf(" off\n")).toBeLessThan(text.indexOf("rm -rf"));
  });

  it("stops no server that is still billed when it is off", () => {
    expect(
      sleepRefusal(spec, sleepOf({ mode: "stop", stopServer: true })),
    ).toMatch(/would not end its bill/);
    expect(sleepRefusal(spec, sleepOf({ mode: "stop" }))).toBeUndefined();
  });

  it("reads the host's answer, and says why a pod did not move", () => {
    const line = (state: string) =>
      `${JSON.stringify({ pod: "dev-alice", user: "alice", state, now: 100, last: 40, why: "ssh", since: 0, keep: 0, log: ["t dev-alice: a verb is at work on it"] })}\n`;
    expect(parseSleepReport(`noise\n${line("awake")}`)).toEqual([
      {
        pod: "dev-alice",
        user: "alice",
        state: "awake",
        lastUsedAt: "1970-01-01T00:00:40Z",
        lastUse: "ssh",
        log: ["t dev-alice: a verb is at work on it"],
      },
    ]);
    const ask = { verb: "sleep" } as const;
    expect(
      podSleepAnswer(`pod-sleep=ok\n${line("asleep")}`, "dev-alice", ask).state,
    ).toBe("asleep");
    expect(() =>
      podSleepAnswer(`pod-sleep=ok\n${line("awake")}`, "dev-alice", ask),
    ).toThrow(/a verb is at work on it/);
    expect(() => podSleepAnswer("pod-sleep=off\n", "dev-alice", ask)).toThrow(
      /no `sync.sleep` in effect/,
    );
  });
});

// The program itself. `flock` and /bin/sh are the host's: a Linux server, which is what CI is.
const onLinux = process.platform === "linux" ? describe : describe.skip;

onLinux("host/pod-sleep.sh", () => {
  let base: string;
  const POD = "dev-alice";
  const NET = "n".repeat(64);
  const WEB = "a".repeat(64);
  const PID = 4242;
  const at = (...p: string[]) => path.join(base, ...p);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text);
  };
  const read = (file: string) =>
    fs.existsSync(at(file)) ? fs.readFileSync(at(file), "utf8") : "";

  const run = (args: string[], over: Record<string, unknown> = {}) => {
    const spec = freshSpec();
    const text = sleepProgram(
      spec,
      sleepOf({ mode: "stop", wakeOnSsh: false, ...over }),
    ).replace(/^SLEEP_BASE=.*$/m, `SLEEP_BASE='${base}'`);
    write("prog.sh", text);
    const r = spawnSync("sh", [at("prog.sh"), ...args], {
      encoding: "utf8",
      env: {
        PATH: `${at("bin")}:${process.env.PATH}`,
        SLEEP_PROC: at("proc"),
        SLEEP_SYS: at("sys"),
      },
    });
    expect(r.stderr).toBe("");
    return r;
  };
  const top = (rows: string[]) =>
    write("top", ["PID PPID TPGID ELAPSED COMMAND", ...rows].join("\n") + "\n");
  const usage = (cpuUsec: number, bytes: number) => {
    write(
      `sys/system.slice/docker-${WEB}.scope/cpu.stat`,
      `usage_usec ${cpuUsec}\n`,
    );
    write(
      `proc/${PID}/net/dev`,
      `Inter-|\n face |\n    lo: 999999999 0\n  eth0: ${bytes} 0\n`,
    );
  };
  /** The last look was `ago` seconds ago, with these counters; the pod was last in use `idle` seconds ago. */
  const seen = (ago: number, cpu: number, bytes: number, idle: number) => {
    const now = Math.floor(Date.now() / 1000);
    write(`sleep/state/${POD}.sample`, `${now - ago} ${cpu} ${bytes}\n`);
    write(`sleep/state/${POD}.last`, `${now - idle} ssh\n`);
  };
  const running = () => read("up").trim().split("\n").filter(Boolean);
  const asleep = () => read(`sleep/state/${POD}.asleep`) !== "";
  const why = () => read(`sleep/state/${POD}.last`).trim().replace(/^\d+ /, "");

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "pod-sleep-"));
    write(
      `containers/${POD}/container.json`,
      JSON.stringify({
        v: 2,
        project: POD,
        user: "alice",
        pod: { net: `${POD}-net-1` },
        repos: [{ kind: "container", slug: "acme/web", sshPort: 2201 }],
      }),
    );
    write("up", `${NET} net\n${WEB} web\n`);
    write(`proc/${PID}/cgroup`, `0::/system.slice/docker-${WEB}.scope/init\n`);
    fs.mkdirSync(at(`proc/${PID}/ns`), { recursive: true });
    fs.symlinkSync("net:[1]", at(`proc/${PID}/ns/net`));
    write(
      "bin/docker",
      `#!/bin/sh
b='${base}'
echo "$*" >> "$b/calls"
case "$*" in
  info) ;;
  ps*) cat "$b/up" ;;
  inspect*-net-1*) grep -q ' net$' "$b/up" && echo ${PID} ;;
  inspect*) echo ${PID} ;;
  top*) [ -f "$b/top" ] && cat "$b/top" || exit 1 ;;
  compose*" stop "*) [ ! -f "$b/stop-fails" ] || exit 1; grep ' net$' "$b/up" > "$b/up.n"; mv "$b/up.n" "$b/up" ;;
  compose*" start "*) echo '${WEB} web' >> "$b/up" ;;
esac
`,
    );
    fs.chmodSync(at("bin/docker"), 0o755);
    top([
      "4242 1 -1 90000 sshd: /usr/sbin/sshd -D",
      "4250 1 -1 90000 postgres",
    ]);
    usage(1_000_000, 5_000);
    seen(60, 1_000_000, 5_000, 7200);
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it("puts an idle pod to sleep: every container but `net` is stopped, none is removed", () => {
    run(["tick"]);
    expect(asleep()).toBe(true);
    expect(running()).toEqual([`${NET} net`]);
    expect(read("calls")).not.toMatch(/ (rm|down|kill) /);
    expect(read("sleep/log")).toMatch(
      /dev-alice: asleep \(idle for 120 minutes/,
    );
  });

  it("only writes it down while it watches, and later says when the pod was next used", () => {
    run(["tick"], { mode: "watch" });
    expect(running()).toHaveLength(2);
    expect(read("sleep/log")).toMatch(/would sleep now \(watching only\)/);
    top(["4300 4242 -1 5 sshd-session: dev@pts/0"]);
    run(["tick"], { mode: "watch" });
    expect(read("sleep/log")).toMatch(
      /in use again 0 minutes after it would have slept \(ssh\)/,
    );
  });

  const busy: [string, () => void, RegExp][] = [
    [
      "somebody is connected over ssh",
      () => top(["4300 4242 -1 5000 sshd: dev@pts/0"]),
      /^ssh$/,
    ],
    [
      "a program somebody started in a terminal still runs",
      () =>
        top([
          "4400 1 4400 9000 -bash",
          "4500 4400 4500 600 /usr/bin/pnpm run build --token=t0p",
        ]),
      /^job: pnpm$/,
    ],
    [
      // The chat runner lives in a window of the pod's tmux; the agent it starts has a session of its own.
      "a chat agent is open: at work on a message, or waiting for its owner's answer",
      () =>
        top([
          "4400 1 -1 90000 tmux: server",
          "4401 4400 4402 89990 -bash",
          "4402 4401 4402 89989 node /opt/factory/coordinator agent run --harness claude",
          "4500 4402 -1 1500 node /usr/local/bin/claude-agent-acp",
        ]),
      /^job: node$/,
    ],
    [
      "the processor works",
      () => usage(1_000_000 + 60 * 400_000, 5_000),
      /^cpu: (3|4)\d%/,
    ],
    [
      "there is traffic",
      () => usage(1_000_000, 5_000 + 60 * 100_000),
      /^traffic: /,
    ],
    [
      "its processes cannot be read",
      () => fs.rmSync(at("top")),
      /^unknown: its processes/,
    ],
    [
      "its processor time cannot be read",
      () => fs.rmSync(at("sys"), { recursive: true }),
      /^unknown: its processor time/,
    ],
    [
      "a counter went back (it was restarted)",
      () => usage(10, 5_000),
      /^started$/,
    ],
  ];
  it.each(busy)("stays awake while %s", (_name, make, reason) => {
    make();
    run(["tick"]);
    expect(asleep()).toBe(false);
    expect(running()).toHaveLength(2);
    expect(why()).toMatch(reason);
  });

  it("is not held for good by a prompt left open, or by a server started days ago", () => {
    top([
      "4400 1 4400 90000 tmux: server",
      "4401 4400 4401 89990 -bash",
      "4500 4401 4500 80000 node server.js",
    ]);
    run(["tick"]);
    expect(asleep()).toBe(true);
  });

  it("does not sleep before its time, nor while its owner keeps it awake", () => {
    seen(60, 1_000_000, 5_000, 3500);
    run(["tick"]);
    expect(asleep()).toBe(false);
    seen(60, 1_000_000, 5_000, 7200);
    run(["keep", POD, "3600"]);
    run(["tick"]);
    expect(asleep()).toBe(false);
    expect(why()).toMatch(/^kept awake until/);
  });

  it("does not touch a pod a verb is working on", () => {
    const lock = at("containers", `.${POD}.lock`);
    fs.writeFileSync(lock, "");
    run(["keep", POD, "0"]);
    const r = spawnSync(
      "flock",
      [lock, "sh", "-c", `sh '${at("prog.sh")}' tick`],
      {
        env: {
          PATH: `${at("bin")}:${process.env.PATH}`,
          SLEEP_PROC: at("proc"),
          SLEEP_SYS: at("sys"),
        },
      },
    );
    expect(r.error).toBeUndefined();
    expect(asleep()).toBe(false);
    expect(read("sleep/log")).toMatch(/a verb is at work on it/);
  });

  it("wakes with what it had, and a pod that was closed is never woken", () => {
    run(["sleep", POD]);
    expect(running()).toHaveLength(1);
    run(["wake", POD, "sync"]);
    expect(running()).toHaveLength(2);
    expect(asleep()).toBe(false);
    // `offboard: close`: the close releases the sleep and stops `net` too.
    run(["sleep", POD]);
    run(["release", POD]);
    write("up", "");
    run(["tick"]);
    run(["wake", POD, "schedule"]);
    expect(running()).toEqual([]);
  });

  it("keeps a pod awake that could not be stopped whole", () => {
    write("stop-fails", "1");
    run(["tick"]);
    expect(asleep()).toBe(false);
    expect(read("sleep/log")).toMatch(
      /could not be stopped, so it stays awake/,
    );
  });

  it("says when an awake pod goes to sleep, kept awake or not, and not where it only watches", () => {
    const now = Math.floor(Date.now() / 1000);
    seen(60, 1_000_000, 5_000, 600);
    const at_ = (over = {}) =>
      Date.parse(
        parseSleepReport(run(["report"], over).stdout)[0]!.sleepsAt ?? "",
      ) / 1000;
    expect(Math.abs(at_() - (now - 600 + 3600))).toBeLessThan(5);
    run(["keep", POD, "14400"]);
    expect(Math.abs(at_() - (now + 14400))).toBeLessThan(5);
    expect(at_({ mode: "watch" })).toBeNaN();
  });

  it("wakes every pod when the fleet stops asking for sleep", () => {
    run(["sleep", POD]);
    run(["off"]);
    expect(running()).toHaveLength(2);
  });

  it("wakes on the schedule once a day, and only on its days", () => {
    run(["sleep", POD]);
    const now = new Date();
    const hhmm = `${String(now.getUTCHours()).padStart(2, "0")}:${String(now.getUTCMinutes()).padStart(2, "0")}`;
    const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    const today = days[now.getUTCDay()]!;
    run(["tick"], {
      wake: { at: hhmm, days: days.filter((d) => d !== today) },
    });
    expect(asleep()).toBe(true);
    run(["tick"], { wake: { at: hhmm, days: [today] } });
    expect(asleep()).toBe(false);
    run(["sleep", POD]);
    run(["tick"], { wake: { at: hhmm, days: [today] } });
    expect(asleep()).toBe(true);
  });
});
