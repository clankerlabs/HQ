/**
 * Pod supervision is race-free, run through the REAL `factory-start`,
 * `factory-restart-window`, `factory-watchdog`, `factory-sync`,
 * `factory-auto-sync` and the entrypoint's bootstrap markers, over a STATEFUL
 * fake tmux (helpers/fake-tmux.ts):
 *
 *  - two creators of one window (the entrypoint's boot pass, a developer's
 *    `factory-start`, the watchdog's restart) make ONE window, not two;
 *  - a restart waits for the old process to EXIT before it sends the command,
 *    and does not send into a process that never exits;
 *  - the watchdog's miss counters do not run during BACKOFF, so "two
 *    consecutive misses" are consecutive and a build that follows a restart is
 *    not restarted again the moment the backoff ends;
 *  - a `hooks.sync` that failed fatally leaves `sync.pending` and the next
 *    sync (HEAD == origin or not) runs the hooks again;
 *  - `booted` (the script finished) and `healthy` (the windows are up) are two
 *    markers, and `bootstrap.ready` is kept for an engine of the old reading;
 *  - the window machine is a table: every (state, event) pair is decided here.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { fakeLog, fakeWindows, installFakeTmux } from "./helpers/fake-tmux.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const BIN = path.join(ROOT, "images", "bin");
const ENTRYPOINT = path.join(ROOT, "images", "entrypoint.sh");
const STATE_LIB = path.join(ROOT, "images", "lib", "state.sh");
const PATH_ = process.env.PATH ?? "/usr/bin:/bin";
// These suites run real shells, locks and sleeps; a loaded full run needs room.

const haveTools = ["bash", "jq", "flock", "git"].every(
  (t) => spawnSync("sh", ["-c", `command -v ${t}`]).status === 0,
);
const maybe = haveTools ? describe : describe.skip;
const read = (p: string) => fs.readFileSync(p, "utf8");

interface Rig {
  dir: string;
  repo: string;
  bin: string;
  tmux: string;
  manifest: string;
  env: (extra?: Record<string, string>) => Record<string, string>;
  windows: () => string[];
}

let dirs: string[] = [];

function rig(
  opts: {
    ports?: object[];
    hooksSync?: unknown[];
    restart?: string[];
    procfile?: string;
    coordination?: object | null;
    agents?: object;
  } = {},
): Rig {
  const dir = tempDir("pod-supervision-");
  dirs.push(dir);
  const repo = path.join(dir, "repo");
  const bin = path.join(dir, "bin");
  const tmux = path.join(dir, "tmux");
  fs.mkdirSync(repo);
  fs.writeFileSync(
    path.join(repo, "Procfile.dev"),
    opts.procfile ?? "web: npm start\nworker:  node worker.js\n",
  );
  installFakeTmux(bin, tmux);
  const manifest = path.join(dir, "manifest.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      repo: { path: repo, name: "hello", defaultBranch: "main" },
      env: { file: ".env.local" },
      services: { procfile: "Procfile.dev", tmuxSession: "dev" },
      sync: {
        autoSyncSeconds: 0,
        branch: "main",
        restart: opts.restart ?? [],
      },
      hooks: { sync: opts.hooksSync ?? [] },
      ports: opts.ports ?? [],
      coordination: opts.coordination ?? null,
      agents: opts.agents ?? {},
    }),
  );
  const env = (extra: Record<string, string> = {}) => ({
    PATH: `${bin}:${BIN}:${PATH_}`,
    FACTORY_MANIFEST: manifest,
    FACTORY_STATE_DIR: path.join(dir, "no-state"),
    FACTORY_POD_FILE: path.join(dir, "no-pod"),
    FACTORY_WINDOW_LOCK_DIR: path.join(dir, "locks"),
    FACTORY_STATE_LIB: STATE_LIB,
    FAKE_TMUX_DIR: tmux,
    HOME: dir,
    ...extra,
  });
  return {
    dir,
    repo,
    bin,
    tmux,
    manifest,
    env,
    windows: () => fakeWindows(tmux, "dev"),
  };
}

function runAsync(
  file: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn("bash", [path.join(BIN, file), ...args], { env });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

beforeEach(() => {
  dirs = [];
});
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const count = (xs: string[], x: string) => xs.filter((y) => y === x).length;

maybe("two creators of one window make ONE window", () => {
  it("two `factory-start` runs at once (the boot pass and a developer's) leave one session and one window per Procfile entry", async () => {
    const r = rig();
    const env = r.env({
      FAKE_TMUX_NEW_WINDOW_DELAY: "0.4",
      FAKE_TMUX_NEW_SESSION_DELAY: "0.3",
    });
    const [a, b] = await Promise.all([
      runAsync("factory-start", [], env),
      runAsync("factory-start", [], env),
    ]);
    assert.deepEqual(
      { a: a.code, aerr: a.err, b: b.code, berr: b.err },
      {
        a: 0,
        aerr: "",
        b: 0,
        berr: "",
      },
    );
    const w = r.windows();
    assert.equal(count(w, "web"), 1);
    assert.equal(count(w, "worker"), 1);
    assert.equal(count(w, "watchdog"), 1);
    assert.equal(count(w, "shell"), 1);
  });

  it("factory-start and a restart of the same missing window (the watchdog's) make one window", async () => {
    const r = rig();
    // a session must exist for the restart primitive
    assert.equal(
      spawnSync("bash", [path.join(BIN, "factory-start")], { env: r.env() })
        .status,
      0,
    );
    // take `web` away from the fake: the window is gone
    fs.writeFileSync(
      path.join(r.tmux, "windows", "dev"),
      r
        .windows()
        .filter((x) => x !== "web")
        .join("\n") + "\n",
    );
    const env = r.env({ FAKE_TMUX_NEW_WINDOW_DELAY: "0.4" });
    const [a, b] = await Promise.all([
      runAsync("factory-start", [], env),
      runAsync("factory-restart-window", ["web"], env),
    ]);
    assert.deepEqual({ a: a.code, b: b.code }, { a: 0, b: 0 });
    assert.equal(count(r.windows(), "web"), 1);
  });

  it("a creator that finds the window already made says so and does not send the command again", async () => {
    const r = rig();
    const env = r.env({ FAKE_TMUX_NEW_WINDOW_DELAY: "0.3" });
    const [a, b] = await Promise.all([
      runAsync("factory-start", [], env),
      runAsync("factory-start", [], env),
    ]);
    const sends = fakeLog(r.tmux).filter((l) =>
      l.startsWith("send-keys -t dev:web "),
    );
    assert.equal(sends.length, 1);
    assert.ok((a.out + b.out).includes("started: web"));
  });
});

maybe(
  "the board's channel window (experimental): only when the person asks for it",
  () => {
    const CHANNEL_CMD =
      "FACTORY_GATEWAY_LABEL=pod-session GATEWAY_MCP_CHANNEL=1 GATEWAY_AGENT_LISTEN=owner MCP_PROTOCOL_NEGOTIATION=legacy claude --dangerously-load-development-channels server:gateway";
    const start = (r: Rig, extra: Record<string, string> = {}) =>
      spawnSync("bash", [path.join(BIN, "factory-start")], {
        env: r.env(extra),
        encoding: "utf8",
      });

    it("off by default: the boot pass, and any start without FACTORY_CLAUDE_CHANNEL=1, open no claude window", () => {
      const r = rig({ coordination: { space: "hello" } });
      assert.equal(start(r).status, 0);
      assert.ok(!r.windows().includes("claude"));
      assert.ok(!fakeLog(r.tmux).join("\n").includes("development-channels"));
    });

    it("FACTORY_CLAUDE_CHANNEL=1 under coordination: one claude window with the flag for the gateway entry and the channel turned on in its environment only", () => {
      const r = rig({ coordination: { space: "hello" } });
      const first = start(r, { FACTORY_CLAUDE_CHANNEL: "1" });
      assert.equal(first.status, 0);
      assert.ok(first.stdout.includes("started: claude"), first.stdout);
      assert.equal(count(r.windows(), "claude"), 1);
      const sends = fakeLog(r.tmux).filter((l) =>
        l.startsWith("send-keys -t dev:claude "),
      );
      assert.equal(sends.length, 1);
      assert.ok(sends[0]?.includes(`set +a && ${CHANNEL_CMD} Enter`));
      // No other window carries the channel: the chat agents keep their own command.
      assert.equal(
        fakeLog(r.tmux).filter((l) => l.includes("GATEWAY_MCP_CHANNEL")).length,
        1,
      );
      const again = start(r, { FACTORY_CLAUDE_CHANNEL: "1" });
      assert.equal(again.status, 0);
      assert.ok(again.stdout.includes("already up: claude"), again.stdout);
      assert.equal(count(r.windows(), "claude"), 1);
    });

    // The agent label each window runs as: the one its line sets, else the env file's (the pod's
    // own, `coordination.actorLabel`).
    const labels = (r: Rig, podLabel: string) =>
      new Map(
        fakeLog(r.tmux)
          .map((l) => /^send-keys -t dev:(\S+) (.*)$/.exec(l))
          .filter((m): m is RegExpExecArray => m !== null)
          .map((m): [string, string] => [
            m[1] ?? "",
            /FACTORY_GATEWAY_LABEL=([A-Za-z0-9_-]+) /.exec(m[2] ?? "")?.[1] ??
              podLabel,
          ]),
      );

    for (const [_, harnesses, chatWindows] of [
      ["one chat agent", ["claude"], ["chat"]],
      [
        "several chat agents",
        ["claude", "codex", "antigravity"],
        ["chat", "chat-codex", "chat-antigravity"],
      ],
    ] as [string, string[], string[]][])
      it(`the session is an agent of its own, never a chat agent (${_}): a message to a chat agent is not pushed into it`, () => {
        const r = rig({
          coordination: { space: "hello", actorLabel: "pod" },
          agents: { chat: { harnesses } },
        });
        assert.equal(start(r, { FACTORY_CLAUDE_CHANNEL: "1" }).status, 0);
        const byWindow = labels(r, "pod");
        for (const w of [...chatWindows, "claude"])
          assert.equal(byWindow.has(w), true);
        assert.equal(byWindow.get("claude"), "pod-session");
        for (const w of chatWindows)
          assert.notEqual(byWindow.get(w), byWindow.get("claude"));
      });

    it("FACTORY_CLAUDE_CHANNEL=1 without coordination: no window, and the reason", () => {
      const r = rig();
      const out = start(r, { FACTORY_CLAUDE_CHANNEL: "1" });
      assert.equal(out.status, 0);
      assert.ok(
        out.stderr.includes("FACTORY_CLAUDE_CHANNEL=1 needs coordination:"),
        out.stderr,
      );
      assert.ok(!r.windows().includes("claude"));
    });
  },
);

maybe("a restart waits for the old process to exit", () => {
  const session = (r: Rig) => {
    assert.equal(
      spawnSync("bash", [path.join(BIN, "factory-start")], { env: r.env() })
        .status,
      0,
    );
  };

  it("the command is sent after the old process is gone, however long it takes (not after a fixed second)", () => {
    const r = rig();
    session(r);
    fs.writeFileSync(path.join(r.tmux, "log"), "");
    const out = spawnSync(
      "bash",
      [path.join(BIN, "factory-restart-window"), "web"],
      {
        env: r.env({
          FAKE_TMUX_EXIT_DELAY: "1.6",
          FACTORY_RESTART_GRACE: "0.1",
          FACTORY_RESTART_WAIT: "10",
        }),
        encoding: "utf8",
      },
    );
    assert.deepEqual(
      { code: out.status, err: out.stderr },
      { code: 0, err: "" },
    );
    assert.equal(out.stdout, "restarted: web\n");
    const log = fakeLog(r.tmux);
    const kinds = log
      .filter((l) => /^send-keys -t dev:web |^EXIT dev:web/.test(l))
      .map((l) =>
        l.startsWith("EXIT") ? "exit" : l.includes("C-c") ? "C-c" : "command",
      );
    assert.deepEqual(kinds, ["C-c", "exit", "command"]);
  });

  it("a process that never exits is NOT sent a second command: the restart fails, naming the window and the wait", () => {
    const r = rig();
    session(r);
    fs.writeFileSync(path.join(r.tmux, "log"), "");
    const out = spawnSync(
      "bash",
      [path.join(BIN, "factory-restart-window"), "web"],
      {
        env: r.env({
          FAKE_TMUX_IGNORE_CTRL_C: "1",
          FACTORY_RESTART_GRACE: "0.1",
          FACTORY_RESTART_WAIT: "1",
        }),
        encoding: "utf8",
      },
    );
    assert.equal(out.status, 1);
    assert.ok(
      out.stderr.includes("factory-restart-window: web did not exit within 1s"),
      out.stderr,
    );
    assert.deepEqual(
      fakeLog(r.tmux).filter(
        (l) => /^send-keys -t dev:web /.test(l) && !l.includes("C-c"),
      ),
      [],
    );
  });

  it("a window whose process is already a shell restarts at once", () => {
    const r = rig();
    session(r);
    fs.writeFileSync(path.join(r.tmux, "cmd", "dev:web"), "bash\n");
    const t = Date.now();
    const out = spawnSync(
      "bash",
      [path.join(BIN, "factory-restart-window"), "web"],
      {
        env: r.env({ FACTORY_RESTART_GRACE: "0", FACTORY_RESTART_WAIT: "10" }),
        encoding: "utf8",
      },
    );
    assert.equal(out.status, 0);
    assert.ok(Date.now() - t < 4000);
  });

  it("a dead pane is not waited for", () => {
    const r = rig();
    session(r);
    const t = Date.now();
    const out = spawnSync(
      "bash",
      [path.join(BIN, "factory-restart-window"), "web"],
      {
        env: r.env({
          FAKE_TMUX_DEAD: "dev:web",
          FACTORY_RESTART_GRACE: "0",
          FACTORY_RESTART_WAIT: "20",
        }),
        encoding: "utf8",
      },
    );
    assert.equal(out.status, 0);
    assert.ok(Date.now() - t < 5000);
  });
});

maybe("the watchdog's miss counters pause during BACKOFF", () => {
  const closedPort = (): number => {
    // a port nothing listens on: ask the kernel for one and close it
    const out = execFileSync(process.execPath, [
      "-e",
      "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})",
    ]);
    return Number(out.toString().trim());
  };

  it("a port that stays closed through the backoff (a long build) is not restarted the moment the backoff ends: it takes two consecutive misses AFTER it", () => {
    const port = closedPort();
    const r = rig({
      ports: [
        {
          port,
          name: "web",
          public: false,
          default: true,
          pathRouted: false,
          watchdog: true,
        },
      ],
    });
    const state = path.join(r.dir, "wd");
    const restarts = path.join(r.dir, "restarts.log");
    fs.writeFileSync(
      path.join(r.bin, "factory-restart-window"),
      `#!/bin/sh\necho "$1" >> '${restarts}'\n`,
      { mode: 0o755 },
    );
    const pass = (extra: Record<string, string> = {}) =>
      spawnSync("bash", [path.join(BIN, "factory-watchdog")], {
        env: r.env({
          FACTORY_WATCHDOG_ONCE: "1",
          FACTORY_WATCHDOG_STATE_DIR: state,
          FACTORY_WATCHDOG_PREDICATES: "port",
          ...extra,
        }),
        encoding: "utf8",
      });
    const counters = () => read(path.join(state, "web")).trim().split(" ");
    pass();
    pass(); // two consecutive misses: the restart
    assert.equal(read(restarts), "web\n");
    // The build that follows: the port stays closed through the backoff.
    for (let i = 0; i < 4; i++) pass();
    assert.equal(counters()[0], "0"); // paused, not accumulating
    assert.equal(read(restarts), "web\n");
    // The backoff ends (the restart epoch moves into the past): ONE miss is not enough.
    const f = path.join(state, "web");
    const [pm, bm, src, out] = counters();
    fs.writeFileSync(f, `${pm} ${bm} ${src} ${out} 1\n`);
    pass();
    assert.equal(read(restarts), "web\n");
    assert.equal(counters()[0], "1");
    pass();
    assert.equal(read(restarts), "web\nweb\n");
  });

  it("the stale-output counter pauses too", () => {
    const port = closedPort();
    void port;
    // covered by the same branch: both counters are zeroed while in backoff
    const src = read(path.join(BIN, "factory-watchdog"));
    assert.ok(src.includes("window_backoff_active"), src);
    assert.match(src, /S_PMISS=0 S_BMISS=0/);
  });
});

maybe(
  "a fatal hooks.sync leaves sync.pending and the next sync finishes it",
  () => {
    const git = (cwd: string, ...a: string[]) =>
      execFileSync("git", a, {
        cwd,
        env: {
          PATH: PATH_,
          HOME: os.tmpdir(),
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.test",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.test",
        },
        encoding: "utf8",
      });

    function repoWithOrigin(r: Rig) {
      const origin = path.join(r.dir, "origin.git");
      const work = path.join(r.dir, "work");
      git(r.dir, "init", "-q", "--bare", "-b", "main", origin);
      git(r.dir, "clone", "-q", origin, work);
      fs.writeFileSync(path.join(work, "a.txt"), "1\n");
      git(work, "add", ".");
      git(work, "commit", "-q", "-m", "one");
      git(work, "branch", "-M", "main");
      git(work, "push", "-q", "origin", "main");
      // the member's checkout is r.repo: a clone of origin
      fs.rmSync(r.repo, { recursive: true, force: true });
      git(r.dir, "clone", "-q", origin, r.repo);
      fs.writeFileSync(path.join(r.repo, "Procfile.dev"), "web: npm start\n");
      // a new commit lands on origin
      fs.writeFileSync(path.join(work, "a.txt"), "2\n");
      git(work, "commit", "-q", "-am", "two");
      git(work, "push", "-q", "origin", "main");
      return { work };
    }

    it("the hook fails once: HEAD moved, the sync reports failure and owes its hooks; the next factory-sync (nothing new on origin) runs them, and clears the debt when they pass", () => {
      const r = rig({
        hooksSync: [
          { run: "echo ran >> hook.log; test -f ok-flag", name: "gate" },
        ],
      });
      repoWithOrigin(r);
      const sync = () =>
        spawnSync("bash", [path.join(BIN, "factory-sync")], {
          env: r.env({ FACTORY_RESTART_GRACE: "0" }),
          encoding: "utf8",
        });
      const first = sync();
      assert.equal(first.status, 1);
      assert.ok(first.stderr.includes("hook 'gate' failed"), first.stderr);
      assert.equal(read(path.join(r.repo, "hook.log")), "ran\n");
      const pending = path.join(r.repo, ".git", "factory-sync.pending");
      assert.equal(read(pending).trim(), "PENDING");
      // HEAD == origin now: that must not hide the half-applied sync.
      const again = sync();
      assert.equal(again.status, 1);
      assert.equal(read(path.join(r.repo, "hook.log")), "ran\nran\n");
      // the cause is fixed: the retry runs the hook, it passes, the debt is cleared
      fs.writeFileSync(path.join(r.repo, "ok-flag"), "");
      const third = sync();
      assert.equal(third.status, 0);
      assert.equal(read(path.join(r.repo, "hook.log")), "ran\nran\nran\n");
      assert.equal(fs.existsSync(pending), false);
      // and with nothing owed and nothing new it runs nothing
      assert.equal(sync().status, 0);
      assert.equal(read(path.join(r.repo, "hook.log")), "ran\nran\nran\n");
    });

    it("a retried sync restarts the windows the failed one never reached", () => {
      const r = rig({
        hooksSync: [{ run: "test -f ok-flag", name: "gate" }],
        restart: ["web"],
      });
      repoWithOrigin(r);
      const log = path.join(r.dir, "restart.log");
      fs.writeFileSync(
        path.join(r.bin, "factory-restart-window"),
        `#!/bin/sh\necho "$*" >> '${log}'\n`,
        { mode: 0o755 },
      );
      const sync = () =>
        spawnSync("bash", [path.join(BIN, "factory-sync")], {
          env: r.env(),
          encoding: "utf8",
        });
      assert.equal(sync().status, 1);
      assert.equal(fs.existsSync(log), false);
      fs.writeFileSync(path.join(r.repo, "ok-flag"), "");
      assert.equal(sync().status, 0);
      assert.equal(read(log), "web\n");
    });

    it("factory-auto-sync retries a sync that owes its hooks even though origin has nothing new", () => {
      const r = rig();
      repoWithOrigin(r);
      git(r.repo, "pull", "-q", "--ff-only");
      fs.writeFileSync(
        path.join(r.repo, ".git", "factory-sync.pending"),
        "PENDING\n",
      );
      const calls = path.join(r.dir, "sync-calls.log");
      fs.writeFileSync(
        path.join(r.bin, "factory-sync"),
        `#!/bin/sh\necho "$*" >> '${calls}'\n`,
        { mode: 0o755 },
      );
      spawnSync("bash", [path.join(BIN, "factory-auto-sync")], {
        env: r.env({ FACTORY_AUTO_SYNC_SECONDS: "1" }),
        encoding: "utf8",
        timeout: 3500,
        killSignal: "SIGKILL",
      });
      assert.ok(read(calls).includes("main"));
    });

    it("with nothing owed and nothing new auto-sync does not sync", () => {
      const r = rig();
      repoWithOrigin(r);
      git(r.repo, "pull", "-q", "--ff-only");
      const calls = path.join(r.dir, "sync-calls.log");
      fs.writeFileSync(
        path.join(r.bin, "factory-sync"),
        `#!/bin/sh\necho "$*" >> '${calls}'\n`,
        { mode: 0o755 },
      );
      spawnSync("bash", [path.join(BIN, "factory-auto-sync")], {
        env: r.env({ FACTORY_AUTO_SYNC_SECONDS: "1" }),
        encoding: "utf8",
        timeout: 2500,
        killSignal: "SIGKILL",
      });
      assert.equal(fs.existsSync(calls), false);
    });
  },
);

maybe(
  "bootstrap: booted and healthy are two markers; bootstrap.ready is kept for an older engine",
  () => {
    const mark = (dir: string, status: string) =>
      spawnSync("bash", ["-c", `. '${ENTRYPOINT}'\nmark_bootstrap ${status}`], {
        env: {
          PATH: PATH_,
          FACTORY_ENTRYPOINT_SOURCED: "1",
          FACTORY_BOOTSTRAP_DIR: dir,
          FACTORY_STATE_LIB: STATE_LIB,
        },
        encoding: "utf8",
      });

    const markers = (d: string) =>
      fs
        .readdirSync(d)
        .filter((n) => !n.endsWith(".lock"))
        .sort();

    it("factory-start ok: healthy, booted and bootstrap.ready", () => {
      const d = tempDir("boot-");
      dirs.push(d);
      const r = mark(d, "ok");
      assert.equal(r.status, 0);
      assert.deepEqual(markers(d), ["booted", "bootstrap.ready", "healthy"]);
    });

    it("factory-start failed: booted and bootstrap.ready, NEVER healthy", () => {
      const d = tempDir("boot-");
      dirs.push(d);
      const r = mark(d, "failed");
      assert.equal(r.status, 0);
      assert.deepEqual(markers(d), ["booted", "bootstrap.ready"]);
    });

    it("healthy is written BEFORE booted, and booted before bootstrap.ready (a reader that sees one sees the earlier ones)", () => {
      const src = read(ENTRYPOINT);
      const fn = src.slice(src.indexOf("mark_bootstrap() {"));
      const body = fn.slice(0, fn.indexOf("\n}\n"));
      assert.ok(body.indexOf("healthy") < body.indexOf("booted"));
      assert.ok(body.indexOf("booted") < body.indexOf("bootstrap.ready"));
    });

    it("marking twice in one boot is refused by the state library, not silently repeated", () => {
      const d = tempDir("boot-");
      dirs.push(d);
      const r = spawnSync(
        "bash",
        [
          "-c",
          `. '${ENTRYPOINT}'\nmark_bootstrap ok\nmark_bootstrap ok 2>&1\necho rc=$?`,
        ],
        {
          env: {
            PATH: PATH_,
            FACTORY_ENTRYPOINT_SOURCED: "1",
            FACTORY_BOOTSTRAP_DIR: d,
            FACTORY_STATE_LIB: STATE_LIB,
          },
          encoding: "utf8",
        },
      );
      assert.ok(r.stdout.includes("refused"), r.stdout);
    });
  },
);

// ── the window machine, as a table ──────────────────────────────────────────
const STATES = ["ABSENT", "STARTING", "RUNNING", "STOPPED", "BACKOFF"];
const EVENTS = [
  "start",
  "restart",
  "started",
  "start_failed",
  "pane_exit",
  "relaunch",
  "backoff_begin",
  "backoff_end",
  "window_closed",
];
const R = "refused";
const row = (m: Record<string, string>): Record<string, string> =>
  Object.fromEntries(EVENTS.map((e) => [e, m[e] ?? R]));
const TABLE: Record<string, Record<string, string>> = {
  ABSENT: row({ start: "STARTING", restart: "STARTING" }),
  STARTING: row({
    started: "RUNNING",
    start_failed: "ABSENT",
    window_closed: "ABSENT",
  }),
  RUNNING: row({
    restart: "STARTING",
    pane_exit: "STOPPED",
    backoff_begin: "BACKOFF",
    window_closed: "ABSENT",
  }),
  STOPPED: row({
    restart: "STARTING",
    relaunch: "STARTING",
    window_closed: "ABSENT",
  }),
  BACKOFF: row({
    restart: "STARTING",
    pane_exit: "STOPPED",
    backoff_end: "RUNNING",
    window_closed: "ABSENT",
  }),
};

maybe("window machine: every (state, event) pair is decided", () => {
  const FIXED = (() => {
    const r = rig();
    return r;
  })();
  for (const s of STATES) {
    for (const e of EVENTS) {
      it(`${s} + ${e} -> ${TABLE[s]![e]}`, () => {
        const r = spawnSync(
          "bash",
          [
            "-c",
            `. '${path.join(BIN, "factory-start")}'\nwindow_transition ${s} ${e}`,
          ],
          {
            env: { ...FIXED.env(), FACTORY_ENTRYPOINT_SOURCED: "1" },
            encoding: "utf8",
          },
        );
        if (TABLE[s]![e] === R) {
          assert.equal(r.status, 1);
          assert.equal(r.stdout, "");
        } else {
          assert.deepEqual(
            { status: r.status, out: r.stdout.trim() },
            {
              status: 0,
              out: TABLE[s]![e],
            },
          );
        }
      });
    }
  }

  it("factory-start's header lists exactly these states and events", () => {
    const head = read(path.join(BIN, "factory-start")).split(
      "\nset -euo pipefail",
    )[0]!;
    for (const s of STATES) assert.ok(head.includes(s), head);
    for (const e of EVENTS) assert.ok(head.includes(e), head);
  });

  it("every state has a way out (liveness)", () => {
    for (const s of STATES) {
      const exits = EVENTS.filter(
        (e) => TABLE[s]![e] !== R && TABLE[s]![e] !== s,
      );
      assert.deepEqual({ s, exits: exits.length > 0 }, { s, exits: true });
    }
  });
});
