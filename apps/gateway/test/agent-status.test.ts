// What a chat agent tells the terminal it runs in, end to end: the real `coordinator agent run` on a
// pseudo-terminal (util-linux `script`), against a real gateway server and the fake coding agent.
// This file plays the terminal: it answers (or does not answer) the question of the Program Status
// Protocol, reads every byte the runner writes, and holds each report to the strict reader written
// from the grammar (tests/standards/osc7501/parser.ts). The bytes themselves, the state map and the
// limits are tested in packages/coordinator/test/status-osc.test.ts.
//
// Proved here: the question is asked; a terminal that answers gets plain reports and one that does not
// gets none of the plain form inside tmux (the wrapped form) and the plain form outside it; the
// agent's records are cleared when it starts and when it stops; SIGUSR2 writes them again;
// `hq agent clear --name` removes an agent's records; no message text and no tool's
// content is in a report.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STATUS, RUN_SAYS } from "@clankerlabs/coordinator/agent/status-osc";
import { sleep, tempDir, waitFor } from "@clankerlabs/common/testing";
import {
  CLI,
  quietly,
  fakeAcpEnv,
  projectRoot,
  testServer,
  watchAcpViolations,
} from "./helpers.ts";
import {
  parse,
  sequences,
  unwrapTmux,
} from "../../../tests/standards/osc7501/parser.ts";

const FAKE = path.join(projectRoot, "test", "fake-acp.ts");
const HOME = "agents/alice/pod";
const ESC = "\x1b";
const QUERY = `${ESC}]7501;?${ESC}\\`;
const FIXED = new Set(
  Object.values(STATUS)
    .flatMap((t) => Object.values(t))
    .filter((e) => e !== RUN_SAYS)
    .map((e) => e.msg),
);

let srv: Awaited<ReturnType<typeof testServer>>;
const noViolations = watchAcpViolations();
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  noViolations();
});

const quote = (s: string) => `'${String(s).replaceAll("'", `'\\''`)}'`;

/**
 * A command on a pseudo-terminal this test plays. `answer`: "yes" (the terminal answers the question of
 * the protocol, then the device attributes), "da" (only the device attributes) or "none".
 */
function onTerminal(args: string[], { env = {}, answer = "yes" } = {}) {
  const command = [
    process.execPath,
    CLI,
    ...(process.env.STATUS_DEBUG ? args : quietly(args)),
  ]
    .map(quote)
    .join(" ");
  const child = spawn("script", ["-qfec", command, "/dev/null"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let out = "";
  let answered = false;
  child.stdout.on("data", (d) => {
    out += d.toString("latin1");
    if (!answered && out.includes(QUERY)) {
      answered = true;
      const reply =
        answer === "yes"
          ? `${ESC}]7501;?;1${ESC}\\${ESC}[?62c`
          : answer === "da"
            ? `${ESC}[?62c`
            : "";
      if (reply) setTimeout(() => child.stdin.write(reply), 40);
    }
  });
  child.stdin.on("error", () => {});
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((r) => child.once("exit", (code, signal) => r({ code, signal })));
  return {
    get out() {
      return out;
    },
    exited,
    /** The pid of the node process the command started (not of `script`). */
    pid(marker: string) {
      for (const p of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
        try {
          const argv = readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0");
          if (
            argv[0] === process.execPath &&
            argv[1] === CLI &&
            argv.includes(marker)
          )
            return Number(p);
        } catch {
          /* gone */
        }
      }
      return null;
    },
    /** What was written since `from`, as parsed sequences. */
    since(from = 0) {
      return sequences(unwrapTmux(out.slice(from).replaceAll(QUERY, "")))
        .sequences;
    },
    async kill() {
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

type Terminal = ReturnType<typeof onTerminal>;
type Report = ReturnType<Terminal["since"]>[number];
type Board = ReturnType<typeof boardFor>;

function boardFor(ws: string) {
  const call = async (
    as: string,
    method: string,
    p: string,
    body?: unknown,
  ) => {
    const r = await fetch(`${srv.url}/b/${ws}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${as}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: r.status,
      data: await r
        .text()
        .then(JSON.parse)
        .catch(() => null),
    };
  };
  const thread = async (id: string) => {
    const t = (await call("alice", "GET", `/messages/${id}`)).data;
    return [t.message, ...t.replies];
  };
  return {
    post: async (text: string) =>
      (await call("alice", "POST", "/messages", { channel: HOME, text })).data
        .message,
    reply: async (re: unknown, text: string) =>
      (await call("alice", "POST", "/messages", { re, text })).data.message,
    thread,
    asks: async (id: string) =>
      (await thread(id)).filter((m) => m.labels.ask === "permission"),
    run: async (id: string) =>
      (await thread(id)).filter((m) => m.labels.run).at(-1) ?? null,
  };
}

/** A runner of the agent `alice.pod` on a terminal, ready: the question was put and the start's clear was written. */
async function runnerOnTerminal(
  ws: string,
  opts: { answer?: string; tmux?: string } = {},
) {
  const dir = tempDir("agent-status-");
  const log = path.join(dir, "prompts.jsonl");
  writeFileSync(log, "");
  await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: ws }),
  });
  const t = onTerminal(
    ["agent", "run", "--harness", "claude", "--cwd", dir, "--command", FAKE],
    {
      answer: opts.answer,
      env: {
        ...fakeAcpEnv({ FAKE_ACP_LOG: log, FAKE_ACP_MODE: "ask" }),
        GATEWAY_CONFIG_DIR: path.join(dir, ".gateway-config"),
        GATEWAY_SERVER: srv.url,
        GATEWAY_WORKSPACE: ws,
        GATEWAY_AGENT: "alice.pod",
        GATEWAY_ROOT: dir,
        GATEWAY_TOKEN: "",
        GATEWAY_AGENT_LISTEN: "owner",
        XDG_STATE_HOME: dir,
        TMUX: opts.tmux ?? "",
      },
    },
  );
  await waitFor(() => t.out.includes(QUERY), {
    timeoutMs: 15_000,
    what: "the question to the terminal",
  });
  await waitFor(
    () => t.since().some((s) => s.ok && s.report!.state === "clear"),
    { timeoutMs: 15_000, what: "the clear at start" },
  );
  // the runner is listening once its card is on the board: a message posted before is older than its start
  await waitFor(
    async () =>
      (await fetch(`${srv.url}/w/${ws}/agents/alice.pod/card?as=bob`))
        .status === 200,
    { timeoutMs: 15_000, what: "the agent's card" },
  );
  return { t, dir, log, board: boardFor(ws) };
}

/** A message that runs to its end: the agent asks, the owner allows, the answer is posted. */
async function oneRun(r: { board: Board; t?: Terminal }) {
  const m = await r.board.post("hello from the owner, secret-word-xyz");
  const ask = await waitFor(async () => (await r.board.asks(m.id))[0], {
    timeoutMs: 15_000,
    what: "the question",
  }).catch(async (e) => {
    throw new Error(
      `${e.message}: ${JSON.stringify((await r.board.thread(m.id)).map((x: { labels: unknown; text: unknown }) => [x.labels, x.text]))}`,
    );
  });
  await r.board.reply(ask.id, "allow");
  await waitFor(async () => (await r.board.run(m.id))?.labels.run === "done", {
    timeoutMs: 15_000,
    what: "the run to end",
  });
  // the board shows the end of the run before the terminal has the record of it: wait for the record
  const terminal = r.t;
  if (terminal)
    await waitFor(
      () => terminal.since().some((s) => s.ok && s.report!.state === "done"),
      { timeoutMs: 15_000, what: "the done record at the terminal" },
    );
  return m;
}

const states = (list: Report[]) =>
  list
    .filter((s) => s.ok)
    .map((s) => s.report!.state + (s.report!.kind ? `:${s.report!.kind}` : ""));

test("1 a terminal that answers the question gets plain reports: clear at start, the run's states in order, clear at stop", async () => {
  const r = await runnerOnTerminal("status1", { answer: "yes" });
  try {
    await oneRun(r);
    const list = r.t.since();
    for (const s of list)
      assert.ok(
        s.ok,
        `${JSON.stringify(s.problems)} in ${JSON.stringify(s.sequence)}`,
      );
    assert.ok(
      !r.t.out.includes(`${ESC}Ptmux;`),
      "plain: the terminal reads it",
    );
    // the first thing written is the clear of the agent's own label
    assert.equal(list[0]!.report!.state, "clear");
    assert.equal(list[0]!.report!.id, "pod");
    // every other report is of this agent, under its label, from the program's own name
    for (const s of list.slice(1)) {
      assert.match(s.report!.id!, /^pod\/[A-Za-z0-9_.+-]{1,32}$/);
      assert.equal(s.report!.app, "claude-code");
    }
    const seen = states(list.slice(1));
    assert.ok(
      seen.indexOf("working") >= 0 &&
        seen.indexOf("blocked:permission") > seen.indexOf("working") &&
        seen.lastIndexOf("done") > seen.indexOf("blocked:permission"),
      seen.join(", "),
    );
    // nothing the owner wrote, and no content of a tool, is in a report: only the fixed sentences
    for (const s of list.slice(1))
      assert.ok(FIXED.has(s.report!.msg), s.report!.msg);
    assert.doesNotMatch(
      Buffer.from(r.t.out, "latin1").toString("utf8"),
      /secret-word-xyz|npm test/,
    );
    // no report is written twice in a row for one thread (the protocol has no heartbeat)
    const keys = list
      .slice(1)
      .map(
        (s) =>
          `${s.report!.id}:${s.report!.state}:${s.report!.kind ?? ""}:${s.report!.msg}`,
      );
    for (let i = 1; i < keys.length; i++) assert.notEqual(keys[i], keys[i - 1]);
  } finally {
    await r.t.kill();
  }
});

test("2 SIGUSR2 writes the agent's records again, after a clear of its own; SIGTERM clears them and the process ends 0", async () => {
  const r = await runnerOnTerminal("status2", { answer: "yes" });
  try {
    await oneRun(r);
    const before = r.t.out.length;
    const pid = r.t.pid(r.dir);
    assert.ok(pid, "the runner's process");
    process.kill(pid, "SIGUSR2");
    const again = await waitFor(
      () => (r.t.since(before).length >= 2 ? r.t.since(before) : null),
      { what: "the records again" },
    );
    assert.equal(again[0]!.report!.state, "clear");
    assert.equal(again[0]!.report!.id, "pod");
    assert.equal(
      again.at(-1)!.report!.state,
      "done",
      "the record of the finished run is back",
    );
    assert.ok(process.kill(pid, 0), "SIGUSR2 did not end the process");
    // stop
    const mark = r.t.out.length;
    process.kill(pid, "SIGTERM");
    const end = await Promise.race([r.t.exited, sleep(15000).then(() => null)]);
    assert.ok(end, "it ended");
    assert.equal(end.code, 0);
    const last = r.t.since(mark);
    assert.equal(last.length, 1, "one clear, not two");
    assert.deepEqual(
      [last[0]!.report!.state, last[0]!.report!.id],
      ["clear", "pod"],
    );
  } finally {
    await r.t.kill();
  }
});

test("3 a terminal that does not answer, outside tmux: the plain form (a terminal that does not know it ignores it)", async () => {
  const r = await runnerOnTerminal("status3", { answer: "none" });
  try {
    await oneRun(r);
    assert.ok(!r.t.out.includes(`${ESC}Ptmux;`));
    const list = r.t.since();
    assert.ok(list.length >= 4 && list.every((s) => s.ok));
    assert.equal(list[0]!.report!.state, "clear");
  } finally {
    await r.t.kill();
  }
});

test("4 a terminal that does not answer, inside tmux: every report is in tmux's passthrough, none is plain, and it reads the same", async () => {
  const r = await runnerOnTerminal("status4", {
    answer: "da",
    tmux: "/tmp/tmux-1000/default,100,0",
  });
  try {
    await oneRun(r);
    const raw = r.t.out;
    assert.equal(
      raw.match(new RegExp(`(?<!${ESC})${ESC}\\]7501;`, "g"))?.length,
      1,
      "the only plain sequence is the question",
    );
    assert.ok(raw.split(`${ESC}Ptmux;${ESC}${ESC}]7501;`).length > 4);
    const list = r.t.since();
    assert.ok(
      list.every((s) => s.ok),
      JSON.stringify(list.filter((s) => !s.ok)),
    );
    assert.equal(list[0]!.report!.state, "clear");
    assert.ok(states(list).includes("done"));
  } finally {
    await r.t.kill();
  }
});

test("5 a terminal that answers inside tmux (a reader is there) gets the plain form", async () => {
  const r = await runnerOnTerminal("status5", {
    answer: "yes",
    tmux: "/tmp/tmux-1000/default,100,0",
  });
  try {
    await oneRun(r);
    assert.ok(!r.t.out.includes(`${ESC}Ptmux;`));
  } finally {
    await r.t.kill();
  }
});

test("6 `hq agent clear --name` removes an agent's records from the terminal it is run in, wrapped inside tmux; exit 0", async () => {
  for (const [tmux, expected] of [
    ["", `${ESC}]7501;state=clear:id=pod${ESC}\\`],
    [
      "/tmp/tmux-1000/default,100,0",
      `${ESC}Ptmux;${ESC}${ESC}]7501;state=clear:id=pod${ESC}${ESC}\\${ESC}\\`,
    ],
  ]) {
    const t = onTerminal(["agent", "clear", "--name", "pod"], {
      env: { TMUX: tmux, GATEWAY_TOKEN: "" },
      answer: "none",
    });
    const end = await Promise.race([t.exited, sleep(15000).then(() => null)]);
    assert.ok(end, "it ended");
    assert.equal(end.code, 0);
    assert.equal(t.out.replace(/\r\n$/, ""), expected);
    assert.ok(parse(unwrapTmux(t.out)).ok);
  }
  // another agent's name is another id: it removes that agent's records and no other's
  const t = onTerminal(["agent", "clear", "--name", "pod-codex"], {
    env: { TMUX: "", GATEWAY_TOKEN: "" },
    answer: "none",
  });
  await t.exited;
  assert.equal(parse(t.out.trim()).report!.id, "pod-codex");
});

test("7 the runner's own log goes to the console without control characters: what the coding agent writes on its error output cannot reach the terminal", async () => {
  const ws = "status7";
  await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: ws }),
  });
  const dir = tempDir("agent-status-");
  const evil =
    "before\x1b]0;pwned\x07\x1b]7501;state=working:id=evil:app=x\x1b\\mid\x9b2J\x7fafter";
  // no --quiet: the log is what is under test, and no terminal: it goes to a pipe like a service's would
  const child = spawn(
    process.execPath,
    [
      CLI,
      "agent",
      "run",
      "--harness",
      "claude",
      "--cwd",
      dir,
      "--command",
      FAKE,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...fakeAcpEnv({ FAKE_ACP_STDERR: evil }),
        GATEWAY_CONFIG_DIR: path.join(dir, ".gateway-config"),
        GATEWAY_SERVER: srv.url,
        GATEWAY_WORKSPACE: ws,
        GATEWAY_AGENT: "alice.pod",
        GATEWAY_ROOT: dir,
        GATEWAY_TOKEN: "",
        GATEWAY_AGENT_LISTEN: "owner",
        XDG_STATE_HOME: dir,
      },
    },
  );
  let err = "";
  child.stderr.on("data", (d) => (err += d.toString("latin1")));
  try {
    await waitFor(
      async () =>
        (await fetch(`${srv.url}/w/${ws}/agents/alice.pod/card?as=bob`))
          .status === 200,
      { timeoutMs: 15_000, what: "the agent's card" },
    );
    await boardFor(ws).post("start the coding agent");
    await waitFor(() => /agent: before/.test(err), {
      timeoutMs: 15_000,
      what: "the coding agent's line in the log",
    });
    // the text is there, with nothing in it that moves a cursor, sets a title or writes a status
    assert.match(err, /agent: before.*mid.*after/);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(err, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  } finally {
    child.kill("SIGKILL");
  }
});

// A terminal nobody reads, and a process that is not in the foreground of its terminal: neither stops the runner.
const hasScript = spawnSync("script", ["--version"]).status === 0;
test(
  "9 a terminal that does not take bytes never holds the runner up: reports it has no room for are dropped, and what it took is whole",
  { skip: !hasScript && "script is not installed" },
  async () => {
    const dir = tempDir("agent-status-flood-");
    const out = path.join(dir, "flood.json");
    // the pseudo-terminal's output is never read, so its buffers fill
    const child = spawn(
      "script",
      [
        "-qfec",
        `${quote(process.execPath)} ${quote(path.join(projectRoot, "test", "status-terminal.ts"))} flood ${quote(out)}`,
        "/dev/null",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    child.stdout.pause();
    child.stdin.on("error", () => {});
    try {
      const result = JSON.parse(
        await waitFor(
          () => (existsSync(out) ? readFileSync(out, "utf8") : null),
          { timeoutMs: 20_000, what: "the flood to end" },
        ),
      );
      assert.equal(result.emitter, true);
      assert.ok(result.ms < 10000, `${result.ms} ms`);
      // what the terminal did take, read now: every report in it is whole, none is cut and none is glued into another
      let taken = "";
      child.stdout.on("data", (d) => (taken += d.toString("latin1")));
      child.stdout.resume();
      await sleep(1500);
      const { sequences: list, rest } = sequences(
        taken.replaceAll(QUERY, "").replaceAll(`${ESC}[c`, ""),
      );
      assert.ok(
        list.length > 20 && list.length < 3000,
        `${list.length} reports arrived of 3000: the rest were dropped`,
      );
      for (const x of list)
        assert.ok(
          x.ok,
          `${JSON.stringify(x.problems)} in ${JSON.stringify(x.sequence.slice(0, 80))}`,
        );
      assert.ok(
        !rest.includes(ESC) && !rest.includes("7501"),
        "nothing of a report is left outside one",
      );
    } finally {
      child.kill("SIGKILL");
    }
  },
);

test(
  "10 a process in the background of an interactive shell does not touch the terminal: it is not stopped, and it has no status to write",
  { skip: !hasScript && "script is not installed" },
  async () => {
    const dir = tempDir("agent-status-bg-");
    const out = path.join(dir, "probe.json");
    const child = spawn(
      "script",
      ["-qfec", "bash --norc --noprofile -i", "/dev/null"],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PS1: "$ " } },
    );
    let shown = "";
    child.stdout.on("data", (d) => (shown += d.toString("latin1")));
    child.stdin.on("error", () => {});
    try {
      await sleep(500);
      child.stdin.write(
        `${quote(process.execPath)} ${quote(path.join(projectRoot, "test", "status-terminal.ts"))} probe ${quote(out)} &\n`,
      );
      const result = JSON.parse(
        await waitFor(
          () => (existsSync(out) ? readFileSync(out, "utf8") : null),
          { timeoutMs: 15_000, what: "the probe to end" },
        ),
      );
      assert.equal(
        result.emitter,
        false,
        "no terminal is touched from the background",
      );
      child.stdin.write("jobs\n");
      await sleep(500);
      assert.doesNotMatch(shown, /Stopped/, "the system did not stop it");
      // and in the foreground of the same shell it gets its terminal
      const fg = path.join(dir, "fg.json");
      child.stdin.write(
        `${quote(process.execPath)} ${quote(path.join(projectRoot, "test", "status-terminal.ts"))} probe ${quote(fg)}\n`,
      );
      assert.equal(
        JSON.parse(
          await waitFor(
            () => (existsSync(fg) ? readFileSync(fg, "utf8") : null),
            { timeoutMs: 15_000, what: "the foreground probe" },
          ),
        ).emitter,
        true,
      );
    } finally {
      child.kill("SIGKILL");
    }
  },
);

// A real tmux: the wrapped form reaches the terminal the developer is attached with when the window allows passthrough, and
// does not when it does not; the plain form never does (tmux drops it).
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
test(
  "8 inside a real tmux the wrapped clear reaches the attached terminal only in a window that allows passthrough",
  { skip: !hasTmux && "tmux is not installed" },
  async () => {
    const sock = `status-${process.pid}`;
    const tmux = (...a: string[]) =>
      spawnSync("tmux", ["-L", sock, "-f", "/dev/null", ...a], {
        encoding: "utf8",
      });
    const clearBytes = `${ESC}]7501;state=clear:id=pod${ESC}\\`;
    const trial = async (passthrough: string, command: string) => {
      tmux("kill-server");
      assert.equal(
        tmux(
          "new-session",
          "-d",
          "-x",
          "100",
          "-y",
          "30",
          "-s",
          "t",
          "bash --norc",
        ).status,
        0,
      );
      tmux("set-option", "-w", "-t", "t", "allow-passthrough", passthrough);
      const c = spawn(
        "script",
        [
          "-qfec",
          `env TERM=xterm-256color tmux -L ${sock} -f /dev/null attach -t t`,
          "/dev/null",
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      c.stdin.on("error", () => {});
      let out = "";
      c.stdout.on("data", (d) => (out += d.toString("latin1")));
      try {
        await sleep(800);
        const mark = out.length;
        tmux("send-keys", "-t", "t", command, "Enter");
        await sleep(1500);
        return out.slice(mark);
      } finally {
        c.kill("SIGKILL");
        tmux("kill-server");
      }
    };
    const run = `GATEWAY_TOKEN= ${quote(process.execPath)} ${quote(CLI)} agent clear --name pod`;
    assert.ok(
      (await trial("on", run)).includes(clearBytes),
      "wrapped, passthrough on: it arrives",
    );
    assert.ok(
      !(await trial("off", run)).includes(clearBytes),
      "wrapped, passthrough off: tmux drops it",
    );
    assert.ok(
      !(
        await trial("on", "printf '\\033]7501;state=clear:id=pod\\033\\\\'")
      ).includes(clearBytes),
      "plain, passthrough on: tmux does not forward it",
    );
  },
);

// The pod's own path, end to end: the real runner in a window of a real tmux, the pod's helper
// (images/bin/factory-status-resend) run by tmux's own hook when a client attaches, and a client
// that was not there while the run happened. The runner's records are dropped by tmux while no
// client shows the window; the hook asks the runner for them again and the client reads them.
test(
  "11 a client that attaches to a real tmux reads a chat runner's current record again, through the pod's hook and the runner's SIGUSR2",
  { skip: (!hasTmux || !hasScript) && "tmux and script are needed" },
  async () => {
    const ws = "status11";
    const sock = `status-hook-${process.pid}`;
    const tmux = (...a: string[]) =>
      spawnSync("tmux", ["-L", sock, "-f", "/dev/null", ...a], {
        encoding: "utf8",
      });
    const dir = tempDir("agent-status-hook-");
    const log = path.join(dir, "prompts.jsonl");
    writeFileSync(log, "");
    await fetch(`${srv.url}/b`, {
      method: "POST",
      headers: {
        authorization: "Bearer alice",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: ws }),
    });
    const env = {
      ...fakeAcpEnv({ FAKE_ACP_LOG: log, FAKE_ACP_MODE: "ask" }),
      GATEWAY_CONFIG_DIR: path.join(dir, ".gateway-config"),
      GATEWAY_SERVER: srv.url,
      GATEWAY_WORKSPACE: ws,
      GATEWAY_AGENT: "alice.pod",
      GATEWAY_ROOT: dir,
      GATEWAY_TOKEN: "",
      GATEWAY_AGENT_LISTEN: "owner",
      XDG_STATE_HOME: dir,
    };
    const assign = Object.entries(env)
      .map(([k, v]) => `${k}=${quote(v)}`)
      .join(" ");
    // a loop, as the pod's chat window is, so the runner is a child of the window's shell
    const loop = `while :; do env ${assign} ${quote(process.execPath)} ${quote(CLI)} agent run --harness claude --cwd ${quote(dir)} --command ${quote(FAKE)}; sleep 1; done`;
    const resend = path.join(
      projectRoot,
      "..",
      "..",
      "images",
      "bin",
      "factory-status-resend",
    );
    const board = boardFor(ws);
    let client;
    try {
      tmux("kill-server");
      assert.equal(
        tmux(
          "new-session",
          "-d",
          "-x",
          "100",
          "-y",
          "30",
          "-s",
          "t",
          "-n",
          "chat-claude",
          loop,
        ).status,
        0,
      );
      tmux(
        "set-option",
        "-w",
        "-t",
        "t:chat-claude",
        "allow-passthrough",
        "on",
      );
      tmux(
        "set-hook",
        "-g",
        "client-attached",
        `run-shell -b "${resend} #{pane_pid} #{q:window_name}"`,
      );
      await waitFor(
        async () =>
          (await fetch(`${srv.url}/w/${ws}/agents/alice.pod/card?as=bob`))
            .status === 200,
        { timeoutMs: 15_000, what: "the agent's card" },
      );
      // the SIGUSR2 handler is installed with the runner's first report
      await sleep(500);
      await oneRun({ board }).catch((e) => {
        throw new Error(
          `${e.message}\n${tmux("capture-pane", "-p", "-t", "t:chat-claude").stdout}`,
        );
      });
      // nobody is attached: the run's records were not passed on. Attach, and read what arrives.
      client = spawn(
        "script",
        [
          "-qfec",
          `env TERM=xterm-256color tmux -L ${sock} -f /dev/null attach -t t`,
          "/dev/null",
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      client.stdin.on("error", () => {});
      let out = "";
      client.stdout.on("data", (d) => (out += d.toString("latin1")));
      const seen = await waitFor(
        () => sequences(out).sequences.some((s) => s.ok),
        { timeoutMs: 15_000, what: "a record at the client" },
      ).then(async () => {
        await sleep(300);
        return sequences(out)
          .sequences.filter((s) => s.ok)
          .map((s) => s.report);
      });
      const last = seen.at(-1);
      assert.equal(last!.state, "done", JSON.stringify(seen));
      assert.match(last!.id!, /^pod\//);
      assert.equal(last!.app, "claude-code");
    } finally {
      client?.kill("SIGKILL");
      tmux("kill-server");
    }
  },
);
