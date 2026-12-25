// The launcher (`gateway-server serve`) as a machine: STARTING, READY, DEGRADED, STOPPING,
// STOPPED. What this file pins is the supervision of the one thing the launcher owns,
// workerd, which holds the whole server with its boards: /healthz is green only when
// the server AND the list of its boards answer, a server that never becomes ready or a
// workerd that dies takes the launcher down (non-zero, so the container restarts)
// instead of leaving 5xx forever, and a shutdown stops workerd (TERM, then KILL).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { createServer } from "node:net";
import { SERVER_CLI, TEST_PORTS, freePort, testServer, tmp, waitFor } from "./helpers.mjs";
import { LAUNCHER, launcherStep } from "../lib/launcher-machine.mjs";
import { createLauncher, STOP_TIMEOUT_MS } from "../lib/launcher.mjs";
import { boardsHealth } from "../src/boards.js";

// ---- the table ------------------------------------------------------------------

const STATES = ["STARTING", "READY", "DEGRADED", "STOPPING", "STOPPED"];
const EVENTS = ["ready", "degraded", "stop", "exited"];
// Every (state, event) pair is decided here: the state it goes to, or null for a
// refusal. A state or event added without deciding every pair fails the build.
const EXPECTED = {
  STARTING: { ready: "READY", degraded: "DEGRADED", stop: "STOPPING", exited: null },
  READY: { ready: "READY", degraded: "DEGRADED", stop: "STOPPING", exited: null },
  DEGRADED: { ready: null, degraded: "DEGRADED", stop: "STOPPING", exited: null },
  STOPPING: { ready: null, degraded: null, stop: "STOPPING", exited: "STOPPED" },
  STOPPED: { ready: null, degraded: null, stop: null, exited: null },
};

test("the launcher machine is data in the shared shape", () => {
  assert.equal(LAUNCHER.name, "launcher");
  assert.equal(LAUNCHER.initial, "STARTING");
  assert.deepEqual([...LAUNCHER.states], STATES);
  assert.deepEqual([...LAUNCHER.events], EVENTS);
  assert.deepEqual(Object.keys(LAUNCHER.transitions).sort(), [...STATES].sort());
});

test("every (state, event) pair is a transition or an explicit refusal", () => {
  for (const s of STATES)
    for (const e of EVENTS) {
      const r = launcherStep(s, e);
      const want = EXPECTED[s][e];
      if (want === null) {
        assert.equal(r.ok, false, `${s} + ${e} must be refused`);
        assert.match(r.reason, new RegExp(s), `the refusal names the state: ${r.reason}`);
        assert.match(r.reason, new RegExp(e), `the refusal names the event: ${r.reason}`);
      } else assert.deepEqual(r, { ok: true, to: want }, `${s} + ${e}`);
    }
  // The table holds exactly what was decided: no extra event hides in a row.
  for (const s of STATES)
    assert.deepEqual(
      Object.keys(LAUNCHER.transitions[s]).sort(),
      EVENTS.filter((e) => EXPECTED[s][e] !== null).sort(),
      `${s}'s row`,
    );
});

test("liveness: every state that is not STOPPED reaches STOPPED", () => {
  for (const s of STATES.filter((x) => x !== "STOPPED")) {
    const seen = new Set([s]);
    let frontier = [s];
    while (frontier.length) {
      const next = [];
      for (const f of frontier)
        for (const e of EVENTS) {
          const r = launcherStep(f, e);
          if (r.ok && !seen.has(r.to)) {
            seen.add(r.to);
            next.push(r.to);
          }
        }
      frontier = next;
    }
    assert.ok(seen.has("STOPPED"), `${s} has no way to STOPPED`);
  }
});

// ---- the controller, on fakes ---------------------------------------------------

/** A stand-in for the workerd child: records the signals it gets, exits when `dieOn` says. */
function fakeChild({ dieOn = ["SIGTERM", "SIGKILL"], log }) {
  const c = new EventEmitter();
  c.exitCode = null;
  c.signalCode = null;
  c.kill = (sig) => {
    log.push(`kill:${sig}`);
    if (dieOn.includes(sig)) {
      setImmediate(() => {
        c.signalCode = sig;
        log.push("child-exit");
        c.emit("exit", null, sig);
      });
    }
    return true;
  };
  return c;
}

function harness({ dieOn, killAfterMs = 5000 } = {}) {
  const log = [];
  const child = fakeChild({ dieOn, log });
  let exited;
  const exit = new Promise((r) => (exited = r));
  const launcher = createLauncher({
    child,
    killAfterMs,
    log: (l) => log.push(`log:${l}`),
    exit: (code) => {
      log.push(`exit:${code}`);
      exited(code);
    },
  });
  return { log, child, launcher, exit };
}

test("a signal stops workerd, then exits 0", async () => {
  const h = harness();
  assert.equal(h.launcher.state, "STARTING");
  h.launcher.ready();
  assert.equal(h.launcher.state, "READY");
  const done = h.launcher.stop("signal SIGTERM", 0);
  assert.equal(h.launcher.state, "STOPPING");
  assert.equal(await h.exit, 0);
  await done;
  assert.equal(h.launcher.state, "STOPPED");
  assert.deepEqual(h.log.filter((l) => !l.startsWith("log:")), ["kill:SIGTERM", "child-exit", "exit:0"]);
});

test("a workerd that ignores TERM is killed after the timeout, and the exit waits for it", async () => {
  const h = harness({ dieOn: ["SIGKILL"], killAfterMs: 60 });
  const t0 = Date.now();
  h.launcher.stop("signal SIGTERM", 0);
  assert.equal(await h.exit, 0);
  assert.ok(Date.now() - t0 >= 55, "waited for the timeout before escalating");
  assert.deepEqual(h.log.filter((l) => !l.startsWith("log:")), ["kill:SIGTERM", "kill:SIGKILL", "child-exit", "exit:0"]);
  assert.ok(STOP_TIMEOUT_MS >= 1000 && STOP_TIMEOUT_MS < 60_000, "the default is a few seconds, under any orchestrator's own kill timer");
});

test("a second stop while stopping is the same stop, not a second shutdown", async () => {
  const h = harness();
  const a = h.launcher.stop("signal SIGTERM", 0);
  const b = h.launcher.stop("signal SIGINT", 0);
  assert.equal(a, b);
  await h.exit;
  assert.equal(h.log.filter((l) => l.startsWith("exit:")).length, 1);
  assert.equal(h.log.filter((l) => l === "kill:SIGTERM").length, 1);
});

test("a server that never becomes ready takes the launcher down non-zero: DEGRADED, then the same orderly shutdown", async () => {
  const h = harness();
  h.launcher.degrade("the server did not become ready: timed out");
  assert.equal(await h.exit, 1);
  assert.equal(h.launcher.state, "STOPPED");
  assert.deepEqual(h.log.filter((l) => !l.startsWith("log:")), ["kill:SIGTERM", "child-exit", "exit:1"]);
  assert.ok(h.log.some((l) => /DEGRADED.*did not become ready/.test(l)), "the reason is logged where the container's log shows it");
  // A `ready` that arrives afterwards changes nothing.
  h.launcher.ready();
  assert.equal(h.launcher.state, "STOPPED");
});

test("workerd exiting by itself ends the launcher with its own code; a signal death is a failure", async () => {
  const a = harness();
  a.launcher.ready();
  a.child.exitCode = 3;
  a.child.emit("exit", 3, null);
  assert.equal(await a.exit, 3);
  assert.deepEqual(a.log.filter((l) => !l.startsWith("log:")), ["exit:3"]);

  const b = harness();
  b.child.signalCode = "SIGKILL";
  b.child.emit("exit", null, "SIGKILL");
  assert.equal(await b.exit, 1, "workerd killed from outside is not a clean stop");
});

test("workerd that cannot start ends the launcher non-zero", async () => {
  const h = harness();
  h.child.emit("error", new Error("spawn workerd ENOENT"));
  assert.equal(await h.exit, 1);
  assert.ok(h.log.some((l) => /could not start workerd/.test(l)));
});

// ---- the health of the boards ---------------------------------------------------

/** An env whose registry answers as `answer` says (or throws), the way a Durable Object namespace is called. */
const envWithRegistry = (answer) => ({
  BOARD: {},
  BOARD_REGISTRY: { idFromName: () => "boards", get: () => ({ fetch: async (request) => answer(request) }) },
});

test("the boards are healthy when the list of boards answers, and never asked about on a server that binds none", async () => {
  const url = new URL("http://127.0.0.1:1/healthz");
  const asked = [];
  const ok = await boardsHealth(envWithRegistry((request) => (asked.push(new URL(request.url).pathname), Response.json({ status: "ok" }))), url);
  assert.deepEqual(ok, { ok: true, detail: "" });
  assert.deepEqual(asked, ["/_host/health"]);
  assert.deepEqual(await boardsHealth({}, url), { ok: true, detail: "" });
});

test("a list of boards that cannot answer makes the server unhealthy, with the reason kept for the log", async () => {
  const url = new URL("http://127.0.0.1:1/healthz");
  const down = await boardsHealth(envWithRegistry(() => Response.json({ status: "unavailable", message: "the object is down" }, { status: 503 })), url);
  assert.deepEqual(down, { ok: false, detail: "the object is down" });
  const thrown = await boardsHealth(envWithRegistry(() => Promise.reject(new Error("no such object"))), url);
  assert.equal(thrown.ok, false);
  assert.match(thrown.detail, /unreachable: no such object/);
});

// ---- on real workerd ------------------------------------------------------------

test("/healthz is green on a running server, and only once the list of boards has answered", async () => {
  const srv = await testServer({ github: { GATEWAY_DEFAULT_WORKSPACE: "front-desk" } });
  try {
    const up = await fetch(`${srv.url}/healthz`);
    assert.equal(up.status, 200);
    assert.equal(await up.text(), "ok\n");
    // The board that exists from the first start is there as soon as the server is healthy.
    const listed = await (await fetch(`${srv.url}/b`, { headers: { authorization: "Bearer alice" } })).json();
    assert.deepEqual(listed.boards.map((b) => [b.name, b.creator]), [["front-desk", null]]);
  } finally {
    await srv.stop();
    srv.cleanup();
  }
});

test("a test server's port is one nothing holds, outside the range the system hands out by itself", async () => {
  const port = await freePort();
  assert.ok(port >= TEST_PORTS.from && port < TEST_PORTS.to, String(port));
  const holder = createServer();
  // A port the system picked: held, and never given to a test.
  await new Promise((r) => holder.listen(0, "127.0.0.1", r));
  try {
    const held = holder.address().port;
    const picks = [held];
    const next = await freePort(() => picks.shift() ?? randomInt(TEST_PORTS.from, TEST_PORTS.to));
    assert.equal(picks.length, 0);
    assert.notEqual(next, held, "a port that is held is passed over");
  } finally {
    holder.close();
  }
});

test("a port is given to one test only, also before its server listens and in another process", async () => {
  const port = await freePort();
  const again = [port];
  const pick = () => again.shift() ?? randomInt(TEST_PORTS.from, TEST_PORTS.to);
  assert.notEqual(await freePort(pick), port, "in this process");
  const helpers = new URL("./helpers.mjs", import.meta.url).href;
  const script = `const { freePort } = await import(${JSON.stringify(helpers)}); await freePort(() => ${port}).then((p) => console.log("given", p), (e) => console.log(e.message));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  await new Promise((r) => child.once("close", r));
  assert.match(out, /^no free port found/, "in another process");
});

/** The CLI as the container runs it. */
async function serveCli() {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER_CLI, "serve", "--port", String(port), "--data", tmp("cb-cli-data-")], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const exited = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
  return { child, port, url: `http://127.0.0.1:${port}`, exited, log: () => log };
}

test("SIGTERM on the CLI stops workerd and exits 0", async () => {
  const s = await serveCli();
  try {
    await waitFor(async () => (await fetch(`${s.url}/healthz`).catch(() => null))?.status === 200, { timeoutMs: 30000, what: "the CLI's server" });
    s.child.kill("SIGTERM");
    const { code } = await s.exited;
    assert.equal(code, 0, s.log());
    await assert.rejects(fetch(`${s.url}/healthz`), "workerd went with it");
  } finally {
    if (s.child.exitCode === null) s.child.kill("SIGKILL");
  }
});
