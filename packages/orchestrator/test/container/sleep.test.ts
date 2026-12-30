import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { FleetSchema, type PodSleep } from "../../src/schema/fleet.js";
import { podPaths } from "../../src/container/layout.js";
import {
  parseSleepReport,
  renderSleepReport,
  podSleepAnswer,
  podSleepScript,
  releaseLine,
  sleepInstallScript,
  sleepProgram,
  sleepRefusal,
  sleepRemoveScript,
  wakeLine,
} from "../../src/container/sleep.js";
import { askPodSleep } from "../../src/container/verbs.js";
import { freshSpec } from "../helpers/specs.js";
import { containerFake, podInputFor } from "./helpers.js";

/**
 * `sync.sleep`: the host's own program (host/pod-sleep.sh) run for real, against a `docker` that answers from
 * files and a kernel (`/proc`, the cgroup counters) made of files, so what counts as "in use" is decided here
 * and not by the machine the test runs on.
 */

const HOST_WAKE = path.resolve(__dirname, "../../host/pod-wake.py");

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
      wakeOnWeb: true,
      wakeOnMessage: true,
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
        uses: [],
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

  it("asks the pod's host without naming a repository: the pod sleeps as a whole", async () => {
    const f = await containerFake({
      sshHook: (script) =>
        script.includes("pod-sleep=ok") ? "pod-sleep=off\n" : undefined,
    });
    await expect(
      askPodSleep(podInputFor(f), f.deps, { verb: "sleep" }),
    ).rejects.toThrow(/no `sync.sleep` in effect/);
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
      sleepOf({ mode: "stop", wakeOnSsh: false, wakeOnWeb: false, ...over }),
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
  const routes = (line: string) =>
    write(`dynamic/${POD}.yml`, `# dev-alice.yml\n${line}\nhttp: {}\n`);
  /** The kernel's list: `<local> <remote> <state>` each. */
  const connections = (list: string[]) =>
    write(
      `proc/${PID}/net/tcp`,
      `  sl  local_address rem_address   st\n${list.map((l, i) => `   ${i}: ${l} 00000000:00000000\n`).join("")}`,
    );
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

  it("the pod's own windows do not keep it awake: they look again every few seconds, for ever", () => {
    // As tmux and `factory-start` make them: a shell a window, the program typed into it.
    top([
      "4400 1 -1 90000 tmux new-session -d -s dev",
      "4410 4400 4411 90000 -bash",
      "4411 4410 4411 89999 bash /usr/local/bin/factory-auto-sync",
      "4412 4411 4411 3 sleep 60",
      "4413 4411 4411 1 git fetch --quiet origin main",
      "4420 4400 4421 90000 -bash",
      "4421 4420 4421 89999 bash /usr/local/bin/factory-watchdog",
      "4422 4421 4421 1 curl -s http://127.0.0.1:3000/",
      "4440 4400 4441 90000 -bash",
      "4441 4440 4441 7 sleep 10",
      "4450 4400 4451 90000 -bash",
      "4451 4450 4451 6 node /opt/factory/coordinator agent run --harness codex --cwd /workspaces",
    ]);
    run(["tick"]);
    expect(asleep()).toBe(true);
  });

  it("idle development servers, the pod's own checks and a port open to anybody do not keep it awake", () => {
    usage(1_000_000 + 60 * 140_000, 5_000 + 60 * 5_000);
    routes("# wakes: 3000");
    connections([
      "0100007F:0BB8 0100007F:D431 01",
      "0000000000000000FFFF00000100007F:0BB8 0000000000000000FFFF00000100007F:D432 01",
      "00000000000000000000000001000000:0BB8 00000000000000000000000001000000:D433 01",
      "050012AC:1F90 020012AC:D434 01",
      "050012AC:D435 08080808:0BB8 01",
      "050012AC:0BB8 020012AC:D436 06",
    ]);
    run(["tick"]);
    expect(asleep()).toBe(true);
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
      "a script somebody started is waiting between two steps",
      () =>
        top([
          "4400 1 4500 9000 -bash",
          "4500 4400 4500 600 bash ./deploy.sh",
          "4501 4500 4500 5 sleep 30",
        ]),
      /^job: bash$/,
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
      "an agent has waited for its owner's answer since yesterday",
      () =>
        top([
          "4400 1 -1 90000 tmux: server",
          "4401 4400 4402 89990 -bash",
          "4402 4401 4402 89989 node /opt/factory/coordinator agent run --harness claude",
          "4500 4402 -1 60000 node /usr/local/bin/claude-agent-acp",
          "4501 4402 4402 60000 sh -c read hq_waits_for_owner",
        ]),
      /^question$/,
    ],
    [
      "a page of its web address is open",
      () => {
        routes("# wakes: 3000 4400");
        // 172.18.0.5:3000, as the host's front door connects to it.
        connections(["050012AC:0BB8 020012AC:D431 01"]);
      },
      /^web$/,
    ],
    [
      "the processor works",
      () => usage(1_000_000 + 60 * 900_000, 5_000),
      /^cpu: (8|9)\d%/,
    ],
    [
      "there is traffic",
      () => usage(1_000_000, 5_000 + 120 * 1024 * 1024),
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

  it("says what held an awake pod lately, by kind, and forgets what is older than the idle time", () => {
    const now = Math.floor(Date.now() / 1000);
    write(
      `sleep/state/${POD}.uses`,
      `${[
        `${now - 9000} ssh`,
        `${now - 300} cpu: 6% of one processor`,
        `${now - 240} job: pnpm`,
        `${now - 180} cpu: 9% of one processor`,
      ].join("\n")}\n`,
    );
    top(["4300 4242 -1 5000 sshd: dev@pts/0"]);
    run(["tick"]);
    const pods = parseSleepReport(run(["report"]).stdout);
    expect(pods[0]!.uses).toEqual([
      { looks: 2, why: "cpu: 9% of one processor" },
      { looks: 1, why: "job: pnpm" },
      { looks: 1, why: "ssh" },
    ]);
    expect(read(`sleep/state/${POD}.uses`).trim().split("\n")).toHaveLength(4);
    expect(
      renderSleepReport({ host: "dev-host", installed: true, pods }),
    ).toMatch(
      /in use lately, by the minute: 2 × cpu: 9% of one processor; 1 × job/,
    );
  });

  it("a message its person wrote to their agent after it fell asleep wakes it, and the capability is on no command line", () => {
    const mark = (ago: number) =>
      write(
        `sleep/state/${POD}.asleep`,
        `${Math.floor(Date.now() / 1000) - ago} web\n`,
      );
    const answers = (body: string, code = 0) => {
      write(
        "bin/curl",
        `#!/bin/sh\necho "$*" > '${base}/curl-args'; cat > '${base}/curl-config'; echo '${body}'; exit ${code}\n`,
      );
      fs.chmodSync(at("bin/curl"), 0o755);
    };
    write(
      `containers/${POD}/web/compose.env`,
      "# Reserved\nFACTORY_BROKER_URL='https://gw.example/broker/git-credential'\nFACTORY_BROKER_SUBJECT='github:7'\nFACTORY_BROKER_REPOS='acme/web'\nFACTORY_BROKER_SECRET='c4p'\nFACTORY_BROKER_EXPIRY='99.ab'\n",
    );
    run(["sleep", POD]);
    mark(600);
    for (const [body, code] of [
      ['{"ago_s":null}', 0],
      ['{"ago_s":900}', 0],
      ["<html>", 0],
      ["", 22],
    ] as const) {
      answers(body, code);
      run(["tick"]);
      expect(asleep()).toBe(true);
    }
    answers('{"ago_s":30}');
    run(["tick"], { wakeOnMessage: false });
    expect(asleep()).toBe(true);
    run(["tick"]);
    expect(asleep()).toBe(false);
    expect(why()).toBe("woken: a message to its agent");
    expect(read("curl-args")).toContain("https://gw.example/broker/asked");
    expect(read("curl-args")).not.toContain("c4p");
    expect(read("curl-config")).toBe(
      'header = "authorization: Bearer c4p"\nheader = "x-factory-subject: github:7"\nheader = "x-factory-repos: acme/web"\nheader = "x-factory-expiry: 99.ab"\n',
    );
  });

  it("a sync that looks after a pod leaves its idle time alone, and one that starts it does not", () => {
    seen(60, 1_000_000, 5_000, 3000);
    const before = read(`sleep/state/${POD}.last`);
    run(["release", POD]);
    expect(read(`sleep/state/${POD}.last`)).toBe(before);
    run(["sleep", POD]);
    run(["release", POD]);
    expect(asleep()).toBe(false);
    expect(why()).toBe("started");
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

describe("host/pod-wake.py", () => {
  // The listener for real, beside a stand-in for the host's script: `wake` starts what the pod would serve.
  let base: string;
  let child: ChildProcess | undefined;
  let port: number;
  const at = (f: string) => path.join(base, f);
  const woken = () =>
    fs.existsSync(at("woken"))
      ? fs.readFileSync(at("woken"), "utf8").trim()
      : "";
  const get = (target: string, headers: Record<string, string>) =>
    new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      http
        .get(
          { host: "127.0.0.1", port, path: target, headers, agent: false },
          (res) => {
            let body = "";
            res.on("data", (d: Buffer) => (body += d.toString()));
            res.on("end", () =>
              resolve({ status: res.statusCode!, headers: res.headers, body }),
            );
          },
        )
        .on("error", reject);
    });
  const PAGE = { accept: "text/html,*/*", "sec-fetch-mode": "navigate" };

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "pod-wake-"));
    const probe = net.createServer();
    port = await new Promise<number>((r) =>
      probe.listen(0, "127.0.0.1", () =>
        r((probe.address() as net.AddressInfo).port),
      ),
    );
    await new Promise((r) => probe.close(r));
    fs.writeFileSync(
      at("app.cjs"),
      `require("http").createServer((q, r) => r.end("app " + q.url)).listen(${port}, "127.0.0.1"); setTimeout(() => process.exit(), 20000);`,
    );
    fs.writeFileSync(
      at("pod-sleep.sh"),
      `echo "$1 $2 $3" > '${base}/woken'\n(sleep 0.5; exec '${process.execPath}' '${base}/app.cjs') >/dev/null 2>&1 &\necho $! > '${base}/app.pid'\n`,
    );
  });
  afterEach(() => {
    child?.kill("SIGKILL");
    if (fs.existsSync(at("app.pid")))
      spawnSync("pkill", ["-KILL", "-f", at("app.cjs")]);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const listen = async (kind: "web" | "ssh") => {
    child = spawn(
      "python3",
      [
        "-I",
        HOST_WAKE,
        at("pod-sleep.sh"),
        "dev-alice",
        kind === "web" ? `web:${port}` : String(port),
      ],
      { stdio: "ignore" },
    );
    for (let i = 0; i < 100; i += 1) {
      // Reads the kernel's list: a connection would be the first one.
      const hex = `:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A`;
      if (fs.readFileSync("/proc/net/tcp", "utf8").includes(hex)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the listener did not start");
  };

  it("a page a person opens wakes the pod, and is served by it", async () => {
    await listen("web");
    const r = await get("/docs?a=1", { ...PAGE, "sec-fetch-user": "?1" });
    expect(r.body).toBe("app /docs?a=1");
    expect(woken()).toBe("wake dev-alice web");
  });

  it("a tab left open does not: it says the pod is asleep, and its link wakes it and leaves no trace in the address", async () => {
    await listen("web");
    const asset = await get("/@vite/client", {
      accept: "*/*",
      "sec-fetch-mode": "no-cors",
    });
    expect([asset.status, asset.body]).toEqual([503, ""]);
    const page = await get('/docs?a=1&b="><script>', PAGE);
    expect(page.status).toBe(503);
    expect(page.body).toContain("This workspace is asleep");
    expect(page.body).not.toContain("<script>");
    expect(woken()).toBe("");
    const link = await get("/docs?a=1&hq-wake", PAGE);
    expect([link.status, link.headers.location]).toEqual([303, "/docs?a=1"]);
    expect(woken()).toBe("wake dev-alice web");
    expect((await get("/docs?a=1", PAGE)).body).toBe("app /docs?a=1");
  });

  it("any connection to an ssh port does, whatever it says", async () => {
    await listen("ssh");
    expect((await get("/", {})).body).toBe("app /");
    expect(woken()).toBe("wake dev-alice ssh");
  });
});
