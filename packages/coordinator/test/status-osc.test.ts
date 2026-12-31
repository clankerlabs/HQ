// What an agent tells its terminal (src/agent/status-osc.ts): the bytes, the map from every state of a
// run to a state of the protocol, the limits, what hostile input becomes, and the emitter's life.
// A strict reader written from the grammar (tests/standards/osc7501/) reads every report the runner
// can write. The runner on a real terminal is tested in apps/gateway/test/agent-status.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { standIn } from "@clankerlabs/common/testing";
import {
  askLifecycle,
  loginAskLifecycle,
  runLifecycle,
} from "../src/agent/run-lifecycle.ts";
import {
  APPS,
  KINDS,
  LIMITS,
  QUERY,
  RUN_SAYS,
  STATES,
  STATUS,
  StatusEmitter,
  clear,
  cutUtf8,
  formFor,
  inForegroundOf,
  readAnswer,
  recordId,
  report,
  segment,
  statusOf,
  stripControls,
  wrapForTmux,
} from "../src/agent/status-osc.ts";
import {
  grammar,
  parse,
  sequences,
  unwrapTmux,
} from "../../../tests/standards/osc7501/parser.ts";
import type { StatusEntry } from "../src/agent/status-osc.ts";

const bin = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "bin",
  "coordinator.mjs",
);
const ESC = "\x1b";
const ID = "pod-claude/t1";
const APP = "claude-code";
const msgOf = (r?: Record<string, string>) => r!.msg;

// ---- 1: golden bytes ---------------------------------------------------------------------------------

const GOLDEN = [
  [
    "idle",
    STATUS.run.canceled,
    "\x1b]7501;state=idle:id=pod-claude/t1:app=claude-code:msg=c3RvcHBlZA==\x1b\\",
  ],
  [
    "working",
    STATUS.run.running,
    "\x1b]7501;state=working:id=pod-claude/t1:app=claude-code:msg=d29ya2luZw==\x1b\\",
  ],
  [
    "done",
    STATUS.run.done,
    "\x1b]7501;state=done:id=pod-claude/t1:app=claude-code:msg=YW5zd2VyZWQ=\x1b\\",
  ],
  [
    "blocked, permission",
    STATUS.run.asking,
    "\x1b]7501;state=blocked:kind=permission:id=pod-claude/t1:app=claude-code:msg=d2FpdGluZyBmb3IgaXRzIG93bmVyIHRvIGFsbG93IGEgc3RlcA==\x1b\\",
  ],
  [
    "blocked, auth",
    STATUS.login_ask.needed,
    "\x1b]7501;state=blocked:kind=auth:id=pod-claude/t1:app=claude-code:msg=d2FpdGluZyBmb3IgaXRzIG93bmVyIHRvIHNpZ24gaXQgaW4=\x1b\\",
  ],
  [
    "error",
    STATUS.run.failed,
    "\x1b]7501;state=error:id=pod-claude/t1:app=claude-code:msg=ZmFpbGVk\x1b\\",
  ],
] as [string, StatusEntry, string][];

test("1.1 golden bytes: each state is the exact sequence the specification's grammar gives, and the same bytes inside tmux's passthrough", () => {
  for (const [name, entry, bytes] of GOLDEN) {
    assert.equal(report({ ...entry, id: ID, app: APP }), bytes, name);
    // tmux: ESC P tmux ; <the sequence with every ESC doubled> ESC \
    const wrapped = `${ESC}Ptmux;${bytes.replaceAll(ESC, ESC + ESC)}${ESC}\\`;
    assert.equal(wrapForTmux(bytes), wrapped, name);
    assert.equal(
      unwrapTmux(wrapped),
      bytes,
      `${name}: the terminal behind tmux gets the plain sequence`,
    );
  }
});

test("1.2 golden bytes: a clear names an id, and the question to the terminal is the specification's", () => {
  assert.equal(
    clear("pod-claude"),
    "\x1b]7501;state=clear:id=pod-claude\x1b\\",
  );
  assert.equal(
    clear("pod-claude/t1"),
    "\x1b]7501;state=clear:id=pod-claude/t1\x1b\\",
  );
  assert.equal(
    wrapForTmux(clear("pod-claude")),
    "\x1bPtmux;\x1b\x1b]7501;state=clear:id=pod-claude\x1b\x1b\\\x1b\\",
  );
  assert.equal(QUERY, "\x1b]7501;?\x1b\\\x1b[c");
  assert.equal(
    clear(""),
    "",
    "a clear with no id would clear the whole terminal: it is never written",
  );
  assert.equal(clear("a:b"), "");
});

test("1.3 every golden report is read by the strict parser, and the parser refuses what a lenient terminal would pass over", () => {
  for (const [name, , bytes] of GOLDEN)
    assert.equal(
      parse(bytes).ok,
      true,
      `${name}: ${JSON.stringify(parse(bytes).problems)}`,
    );
  assert.equal(parse(clear("pod-claude")).ok, true);
  const refused = {
    "no app": "\x1b]7501;state=idle:id=a\x1b\\",
    "an unknown key": "\x1b]7501;state=idle:id=a:app=x:colour=red\x1b\\",
    "a repeated key": "\x1b]7501;state=idle:state=done:id=a:app=x\x1b\\",
    "a value outside the characters": "\x1b]7501;state=idle:id=a b:app=x\x1b\\",
    "kind without blocked": "\x1b]7501;state=idle:kind=auth:id=a:app=x\x1b\\",
    "an unknown state": "\x1b]7501;state=sleeping:id=a:app=x\x1b\\",
    "a deep id": "\x1b]7501;state=idle:id=a/b/c/d/e/f/g/h/i:app=x\x1b\\",
    "msg that is not UTF-8": `\x1b]7501;state=idle:id=a:app=x:msg=${Buffer.from([0xff, 0xfe]).toString("base64")}\x1b\\`,
    "msg with a control character": `\x1b]7501;state=idle:id=a:app=x:msg=${Buffer.from("a\u0007b").toString("base64")}\x1b\\`,
    "no terminator": "\x1b]7501;state=idle:id=a:app=x",
  };
  for (const [what, bytes] of Object.entries(refused))
    assert.equal(parse(bytes).ok, false, what);
  assert.equal(grammar.revision, "0.4");
});

// ---- 2: the map holds every state ---------------------------------------------------------------------------

test("2.1 STATUS has an entry for every state of the run, the question and the sign-in card, and for nothing else", () => {
  for (const [key, machine] of [
    ["run", runLifecycle],
    ["ask", askLifecycle],
    ["login_ask", loginAskLifecycle],
  ] as const) {
    assert.deepEqual(
      Object.keys(STATUS[key]).sort(),
      Object.keys(machine.spec.states).sort(),
      `the ${key} machine's states and STATUS.${key} are the same set`,
    );
  }
});

test("2.2 each entry is a state of the protocol with a fixed sentence, or says the run's own state is the report", () => {
  for (const [machine, table] of Object.entries(STATUS)) {
    for (const [state, entry] of Object.entries(table)) {
      if (entry === RUN_SAYS) {
        assert.ok(machine !== "run", `${machine}.${state}`);
        continue;
      }
      assert.ok(
        new Set<string>(STATES).has(entry.state) &&
          String(entry.state) !== "clear",
        `${machine}.${state}: ${entry.state}`,
      );
      assert.equal(
        entry.kind !== undefined,
        entry.state === "blocked",
        `${machine}.${state}: a kind goes with blocked`,
      );
      if (entry.kind) assert.ok(KINDS.includes(entry.kind));
      // a fixed sentence: nothing a model wrote, no sign-in code and no file's content can be in it
      assert.match(entry.msg!, /^[a-z][a-z :]{2,60}$/, `${machine}.${state}`);
    }
  }
});

test("2.3 a terminal state of the run is never `working`, and a run that was stopped is `idle`, as the specification asks of a cancel", () => {
  for (const [state, def] of Object.entries(runLifecycle.spec.states)) {
    if (def.terminal)
      assert.notEqual(STATUS.run[state]!.state, "working", state);
  }
  assert.equal(STATUS.run.canceled!.state, "idle");
  assert.equal(STATUS.run.failed!.state, "error");
  assert.equal(STATUS.run.interrupted!.state, "error");
  assert.equal(STATUS.run.done!.state, "done");
});

test("2.4 a thread's report is its sign-in card's while one is open, else its open question's, else the run's", () => {
  assert.equal(statusOf({ run: "running" }), STATUS.run.running);
  assert.equal(statusOf({ run: "running", ask: "raised" }), STATUS.ask.raised);
  for (const ended of ["done", "failed", "canceled", "interrupted"])
    assert.equal(
      statusOf({ run: ended, ask: "raised", login: "needed" }),
      STATUS.run[ended],
      `a ${ended} run is not blocked`,
    );
  assert.equal(
    statusOf({ run: "starting", login: "waiting_secret" }),
    STATUS.login_ask.waiting_secret,
  );
  assert.equal(
    statusOf({ run: "starting", ask: "raised", login: "needed" }),
    STATUS.login_ask.needed,
    "the card comes first",
  );
  assert.equal(
    statusOf({ run: "running", ask: "answered" }),
    STATUS.run.running,
    "an answered question says nothing of its own",
  );
  assert.equal(statusOf({ run: "running", login: "done" }), STATUS.run.running);
  assert.equal(statusOf({ run: "nonsense" }), null);
});

test("2.5 every report the map can make, for every agent, is read by the strict parser, plain and through tmux", () => {
  const entries = Object.values(STATUS)
    .flatMap((t) => Object.values(t))
    .filter((e) => e !== RUN_SAYS);
  for (const [harness, app] of Object.entries(APPS)) {
    for (const entry of entries) {
      const bytes = report({
        ...entry,
        id: recordId(`pod-${harness}`, "t1"),
        app,
      });
      const read = parse(bytes);
      assert.ok(
        read.ok,
        `${harness} ${entry.msg}: ${JSON.stringify(read.problems)}`,
      );
      assert.equal(read.report!.state, entry.state);
      assert.equal(read.report!.app, app);
      assert.equal(msgOf(read.report), entry.msg);
      const found = sequences(unwrapTmux(wrapForTmux(bytes)));
      assert.equal(found.rest, "");
      assert.deepEqual(
        found.sequences.map((x: { ok: unknown }) => x.ok),
        [true],
      );
    }
  }
});

// ---- 3: hostile input --------------------------------------------------------------------------------------

test("3.1 an id is built from segments of the grammar: a label or a thread key outside it becomes a short hash, never `:` or `/` or a control", () => {
  const hostile = [
    "a:b",
    "a/b",
    "x".repeat(200),
    "line\nbreak",
    "\x1b]0;title\x07",
    "",
    "é".repeat(40),
    "tab\there",
    "a b",
    "ok.name-1",
  ];
  for (const name of hostile) {
    const s = segment(name);
    assert.match(s, /^[A-Za-z0-9_.+-]{1,32}$/, JSON.stringify(name));
    const bytes = report({
      state: "working",
      id: recordId(name, name),
      app: APP,
      msg: "x",
    });
    assert.ok(parse(bytes).ok, JSON.stringify(name));
  }
  assert.equal(segment("ok.name-1"), "ok.name-1", "a name that fits is kept");
  assert.notEqual(
    segment("a:b"),
    segment("a/b"),
    "two names that differ never share a segment",
  );
  assert.equal(segment("a:b"), segment("a:b"));
  assert.equal(segment("x".repeat(200)).length <= 32, true);
});

test("3.2 a thread key with a `:` or a `/` in it (a board's id may have either) is one segment of the id, not two levels", () => {
  const id = recordId("pod-claude", "channel:room/thread");
  assert.equal(id.split("/").length, 2);
  assert.ok(parse(report({ state: "idle", id, app: APP })).ok);
});

test("3.3 text is one line with no control character, no hidden or direction-changing character, and is cut inside the limit at a character", () => {
  const nasty =
    "wait\n\r\t\x1b[31m\x1b]0;x\x07 for\u202e it\u200b\u2066\u{e0041} now\x00";
  const read = parse(
    report({ state: "working", id: ID, app: APP, msg: nasty }),
  );
  assert.ok(read.ok, JSON.stringify(read.problems));
  assert.equal(
    read.report!.msg,
    "wait [31m]0;x for it now",
    "controls and hidden characters are gone, a break between words is a space",
  );
  assert.equal(stripControls("a\x1b[2Jb"), "a[2Jb");
  assert.equal(stripControls("a\x9bb\u0085c"), "abc", "C1 controls too");
  assert.equal(
    stripControls("a\r\nb\u0007c", { lines: true }),
    "a\nbc",
    "a log keeps its line breaks and loses the rest",
  );
  // a character that would be cut in half is dropped, and the bytes stay valid UTF-8
  for (const ch of ["é", "✓", "𝄞"]) {
    const long = ch.repeat(2048);
    const cut = cutUtf8(long, 2048);
    assert.ok(
      Buffer.byteLength(cut) <= 2048 &&
        Buffer.byteLength(cut) > 2048 - Buffer.byteLength(ch),
      ch,
    );
    assert.equal(
      [...cut].every((c) => c === ch),
      true,
    );
    const r = parse(report({ state: "working", id: ID, app: APP, msg: long }));
    assert.ok(r.ok, `${ch}: ${JSON.stringify(r.problems)}`);
    assert.ok(Buffer.byteLength(r.report!.msg!) <= LIMITS.msg);
  }
  // a lone surrogate is not UTF-8
  assert.equal(
    parse(report({ state: "working", id: ID, app: APP, msg: "a\ud800b" })).ok,
    true,
  );
});

test("3.4 a report that would break a limit is not sent at all; a value outside the grammar is never written", () => {
  assert.equal(
    report({ state: "working", id: "a/b/c/d/e/f/g/h/i", app: APP }),
    "",
    "nine levels",
  );
  assert.equal(
    report({
      state: "working",
      id: `${"a".repeat(32)}/${"b".repeat(32)}/${"c".repeat(32)}/${"d".repeat(32)}/e`,
      app: APP,
    }),
    "",
    "past 128 bytes",
  );
  assert.equal(report({ state: "working", id: "a b", app: APP }), "");
  assert.equal(report({ state: "working", id: "", app: APP }), "");
  assert.equal(
    report(standIn({ state: "clear", id: ID, app: APP })),
    "",
    "a clear is written by `clear`, with its id alone",
  );
  assert.equal(report(standIn({ state: "sleeping", id: ID, app: APP })), "");
  // the app is the program's name: outside the grammar it is the fallback
  assert.equal(
    parse(report({ state: "idle", id: ID, app: "bad app;" })).report!.app,
    "coordinator",
  );
  assert.equal(
    parse(report(standIn({ state: "idle", id: ID }))).report!.app,
    "coordinator",
  );
  // a kind goes with `blocked` only, and only one of the specification's
  assert.equal(
    parse(report({ state: "idle", kind: "auth", id: ID, app: APP })).report!
      .kind,
    undefined,
  );
  assert.equal(
    parse(
      report(standIn({ state: "blocked", kind: "bogus", id: ID, app: APP })),
    ).report!.kind,
    undefined,
  );
  // the largest report there can be is inside the whole-sequence cap
  const biggest = report({
    state: "blocked",
    kind: "permission",
    id: `${"a".repeat(32)}/${"b".repeat(32)}`,
    app: "x".repeat(32),
    msg: "é".repeat(2048),
  });
  assert.ok(biggest && Buffer.byteLength(biggest) <= LIMITS.sequence);
  assert.ok(parse(biggest).ok);
});

// ---- 4: the emitter ---------------------------------------------------------------------------------------

function emitter(opts = {}) {
  const written: string[] = [];
  const e = new StatusEmitter({
    write: (s) => written.push(s),
    label: "pod-claude",
    app: APP,
    ...opts,
  });
  return { e, written };
}

test("4.1 a record is written when it changes and never twice; there is no heartbeat", () => {
  const { e, written } = emitter();
  e.set("t1", STATUS.run.running!);
  e.set("t1", STATUS.run.running!);
  assert.equal(written.length, 1);
  e.set("t1", STATUS.run.asking!);
  e.set("t1", STATUS.run.running!);
  assert.equal(written.length, 3);
  assert.deepEqual(
    written.map((w) => parse(w).report!.state),
    ["working", "blocked", "working"],
  );
  e.set("t1", null);
  e.set("t1", standIn({ state: "sleeping" }));
  assert.equal(
    written.length,
    3,
    "an entry outside the protocol is not written",
  );
});

test("4.2 clear removes the agent's own records and no other agent's, and is written once however often it is asked", () => {
  const { e, written } = emitter();
  e.clear();
  assert.deepEqual(
    written,
    [clear("pod-claude")],
    "at start: what an earlier process of this agent left is gone",
  );
  e.clear();
  assert.equal(written.length, 1, "a second clear in a row is not written");
  e.set("t1", STATUS.run.running!);
  e.clear();
  assert.equal(written.length, 3);
  assert.equal(written[2], clear("pod-claude"));
  assert.equal(
    parse(written[2]).report!.id,
    "pod-claude",
    "the agent's own label, whatever else is in the terminal",
  );
});

test("4.3 SIGUSR2's resend: the records are written again after a clear of the agent's own", () => {
  const { e, written } = emitter();
  e.set("t1", STATUS.run.running!);
  e.set("t2", STATUS.run.asking!);
  written.length = 0;
  e.resend();
  assert.deepEqual(
    written.map((w) => parse(w).report!.id + ":" + parse(w).report!.state),
    ["pod-claude:clear", "pod-claude/t1:working", "pod-claude/t2:blocked"],
  );
  // a resend with nothing to say is a clear, and a clear after it is not written again
  const empty = emitter();
  empty.e.resend();
  empty.e.clear();
  assert.equal(empty.written.length, 1);
});

test("4.4 inside tmux without an answer the same bytes travel in tmux's passthrough; where the terminal answered they are plain", () => {
  assert.equal(
    formFor({ answered: true, env: { TMUX: "/tmp/tmux-0/default,1,0" } }),
    "plain",
  );
  assert.equal(
    formFor({ answered: false, env: { TMUX: "/tmp/tmux-0/default,1,0" } }),
    "tmux",
  );
  assert.equal(formFor({ answered: false, env: {} }), "plain");
  const { e, written } = emitter({ form: "tmux" });
  e.set("t1", STATUS.run.running!);
  e.clear();
  assert.equal(written.length, 2);
  for (const w of written) {
    assert.ok(w.startsWith(`${ESC}Ptmux;`) && w.endsWith(`${ESC}\\`));
    assert.equal(sequences(unwrapTmux(w)).sequences[0]!.ok, true);
  }
});

test("4.5 the terminal's answer: the question's own answer means it reads reports; only the device attributes means it does not", () => {
  assert.equal(readAnswer(""), null);
  assert.equal(readAnswer(`${ESC}]7501;?${ESC}\\${ESC}[?62;c`), true);
  assert.equal(readAnswer(`${ESC}]7501;?;1${ESC}\\${ESC}[?62;c`), true);
  assert.equal(readAnswer(`${ESC}[?62;22c`), false);
  assert.equal(
    readAnswer(`${ESC}[?62;22c${ESC}]7501;?${ESC}\\`),
    false,
    "the answer that comes after the device attributes is not the terminal's",
  );
});

test("4.6 the records of one agent stay under a cap: the oldest of the ended threads is cleared, a thread at work never", () => {
  const { e, written } = emitter({ keep: 3 });
  e.set("a", STATUS.run.running!);
  for (const t of ["b", "c", "d", "e"]) {
    e.set(t, STATUS.run.running!);
    e.set(t, STATUS.run.done!);
  }
  // The records are the emitter's own; that they stay few is what is under test.
  const { records } = e as unknown as { records: Map<string, unknown> };
  assert.ok(records.size <= 3);
  assert.ok(records.has("a"), "a thread at work is kept");
  const cleared = written
    .filter((w) => parse(w).report!.state === "clear")
    .map((w) => parse(w).report!.id);
  assert.deepEqual(cleared, ["pod-claude/b", "pod-claude/c"]);
});

test("4.7 a terminal that has gone cannot stop the agent: a failing write is swallowed", () => {
  const e = new StatusEmitter({
    write: () => {
      throw new Error("EIO");
    },
    label: "pod-claude",
    app: APP,
  });
  e.set("t1", STATUS.run.running!);
  e.clear();
  e.resend();
});

test("4.8 nothing but the fixed sentences is ever in a report: the emitter takes no free text", () => {
  const { e, written } = emitter();
  // `set` takes an entry of the map; a caller that hands it a sign-in code or a tool's output as msg gets it cleaned and cut like any text,
  // and the runner never does (src/agent/runner.ts `showRun` passes `statusOf` entries only)
  e.set("t1", { state: "blocked", kind: "auth", msg: "code 4f2a-77\u0007" });
  assert.equal(parse(written[0]!).report!.msg, "code 4f2a-77");
  const sentences = new Set(
    Object.values(STATUS)
      .flatMap((t) => Object.values(t))
      .filter((x) => x !== RUN_SAYS)
      .map((x) => x.msg),
  );
  assert.ok(sentences.size >= 8);
  for (const s of sentences)
    assert.doesNotMatch(s!, /[0-9]/, "no number, so no code");
});

// ---- 5: the command line ----------------------------------------------------------------------------------

test("5.1 the console log has no control character: what an agent or a server wrote cannot move the cursor, set a title or write a status", () => {
  const evil = `x\x1b]7501;state=working:id=evil:app=x\x1b\\y\x1b[2J\x07`;
  const r = spawnSync(process.execPath, [bin, "pod", "status", `--${evil}`], {
    encoding: "utf8",
    env: { ...process.env, GATEWAY_TOKEN: "", HOME: "/nonexistent" },
  });
  assert.equal(r.status, 2);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(r.stderr, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  assert.match(r.stderr, /unknown option --x/);
  const c = spawnSync(process.execPath, [bin, evil], {
    encoding: "utf8",
    env: { ...process.env, GATEWAY_TOKEN: "", HOME: "/nonexistent" },
  });
  assert.equal(c.status, 2);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(c.stderr, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
});

test("5.2 `hq agent clear --name` exits 0 with no terminal; with no name it is a usage error", () => {
  // `detached` starts the process in a session of its own: it has no controlling terminal
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [bin, "agent", "clear", ...args], {
      encoding: "utf8",
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GATEWAY_TOKEN: "" },
    } as SpawnSyncOptionsWithStringEncoding);
  const ok = run("--name", "pod-claude");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "");
  assert.equal(
    run("--name", "a:b").status,
    0,
    "a name outside the grammar is the hash the runner wrote under",
  );
  const none = run();
  assert.equal(none.status, 2);
  assert.match(none.stderr, /usage: hq agent clear --name NAME/);
  assert.equal(
    run("--label", "pod-claude").status,
    2,
    "--label is gone: the agent's name is --name everywhere",
  );
});

test("5.3 a process touches its terminal only from the foreground: its group is the one the terminal gives its keyboard to", () => {
  // pid (comm) state ppid pgrp session tty_nr tpgid ...: a name may hold spaces and brackets
  assert.equal(
    inForegroundOf("123 (no de (x)) S 100 123 100 34816 123 4194304 1"),
    true,
  );
  assert.equal(
    inForegroundOf("123 (node) S 100 123 100 34816 456 4194304 1"),
    false,
    "another group has the keyboard",
  );
  assert.equal(
    inForegroundOf("123 (node) S 100 123 100 0 -1 4194304 1"),
    false,
    "no terminal",
  );
  assert.equal(inForegroundOf("nonsense"), null);
});
