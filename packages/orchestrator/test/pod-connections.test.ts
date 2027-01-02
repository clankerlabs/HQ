/**
 * `images/bin/factory-pod-connections`, EXECUTED: the pod's
 * `net` keeps a connected credential live in the egress proxy. A stub broker
 * (`GET /broker/connections`, the long-poll included) and a stub of the
 * proxy's management API (`POST /v1/reload`, the per-pod key) run in this
 * process; `curl`, `jq`, `cp` and `mv` are wrapped to record their argv, so
 * the test can show no value ever reaches a command line, stdout or stderr.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { tempDir, waitFor } from "@clankerlabs/common/testing";

const SCRIPT = path.resolve(
  import.meta.dirname,
  "../../../images/bin/factory-pod-connections",
);
const CAP = "broker-capability-LEAK-CANARY";
const KEY = "management-key-LEAK-CANARY";
const VALUE = "ck_connected_LEAK-CANARY value";
const FALLBACK = "ck_store_fallback_LEAK-CANARY";

const tools = ["curl", "jq", "flock", "cmp"];
const haveTools = tools.every(
  (t) => spawnSync("sh", ["-c", `command -v ${t}`]).status === 0,
);
const maybe = haveTools ? describe : describe.skip;

interface BrokerState {
  version: number;
  connections: { name: string; value: string }[];
  addresses?: { host: string; until: number }[];
  status: number;
  /** A 401/403 that did NOT come from the gateway (an edge page): no broker stage header. */
  edge?: boolean;
}

let dir: string;
let egress: string;
let stubs: string;
let server: http.Server;
let port: number;
let state: BrokerState;
let waiters: (() => void)[];
let reads: { url: string; headers: http.IncomingHttpHeaders }[];
let reloads: { authorization: string | undefined }[];
let reloadStatus: number;

/** Move the broker's state; a held long-poll answers at once. */
function setState(next: Partial<BrokerState>): void {
  state = { ...state, ...next, version: state.version + 1 };
  const w = waiters;
  waiters = [];
  for (const f of w) f();
}

function answer(res: http.ServerResponse): void {
  if (state.status !== 200) {
    // The gateway's refusals say which stage refused (src/broker.js `deny`).
    const gateway =
      (state.status === 401 || state.status === 403) && !state.edge;
    res
      .writeHead(state.status, {
        "content-type": "text/plain",
        ...(gateway ? { "x-factory-broker-stage": "authenticate" } : {}),
      })
      .end(gateway ? "the broker capability does not match\n" : "{}");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      version: state.version,
      connections: state.connections,
      addresses: state.addresses,
    }),
  );
}

beforeEach(async () => {
  dir = tempDir("pod-connections-");
  egress = path.join(dir, "_egress");
  stubs = path.join(dir, "stubs");
  fs.mkdirSync(path.join(egress, "secrets"), { recursive: true });
  fs.mkdirSync(path.join(egress, "fallback"), { recursive: true });
  fs.mkdirSync(stubs);
  fs.writeFileSync(
    path.join(egress, "connect.json"),
    JSON.stringify({
      servers: [{ name: "clanker", bearer: "CLANKER_API_KEY" }],
    }),
  );
  // Each tool is wrapped: its argv is recorded, then the real one runs.
  for (const t of ["curl", "jq", "cp", "mv"]) {
    const real = spawnSync("sh", ["-c", `command -v ${t}`], {
      encoding: "utf8",
    }).stdout.trim();
    fs.writeFileSync(
      path.join(stubs, t),
      `#!/bin/sh\nprintf '%s %s\\n' '${t}' "$*" >> '${path.join(dir, "argv")}'\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
  }
  state = { version: 1, connections: [], status: 200 };
  waiters = [];
  reads = [];
  reloads = [];
  reloadStatus = 200;
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/broker/connections" && req.method === "GET") {
      reads.push({ url: req.url ?? "", headers: req.headers });
      const since = url.searchParams.get("since");
      const wait = Number(url.searchParams.get("wait") ?? 0);
      if (since !== null && Number(since) === state.version && wait > 0) {
        let done = false;
        const once = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          answer(res);
        };
        const timer = setTimeout(once, wait * 1000);
        waiters.push(once);
        return;
      }
      answer(res);
      return;
    }
    if (url.pathname === "/v1/reload" && req.method === "POST") {
      reloads.push({ authorization: req.headers.authorization });
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        res.writeHead(401).end('{"error":"unauthorized"}');
        return;
      }
      res.writeHead(reloadStatus).end('{"status":"ok"}');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const f of waiters) f();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(dir, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${stubs}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    FACTORY_EGRESS_DIR: egress,
    FACTORY_STATE_LIB: path.resolve(
      import.meta.dirname,
      "../../../images/lib/state.sh",
    ),
    FACTORY_BROKER_URL: `http://127.0.0.1:${port}/broker/git-credential`,
    FACTORY_BROKER_SUBJECT: "github:42",
    FACTORY_BROKER_REPOS: "clankerlabs/hq",
    FACTORY_BROKER_SECRET: CAP,
    FACTORY_EGRESS_MANAGEMENT_URL: `http://127.0.0.1:${port}`,
    FACTORY_EGRESS_MANAGEMENT_KEY: KEY,
    FACTORY_CONNECTIONS_WAIT: "2",
    FACTORY_CONNECTIONS_IDLE: "1",
    FACTORY_CONNECTIONS_MAX_BACKOFF: "1",
    ...extra,
  };
}

/** Run the script without blocking this process's event loop (the stubs live here). */
function run(
  args: string[],
  extra: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn("bash", [SCRIPT, ...args], { env: env(extra) });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += String(d)));
    p.stderr.on("data", (d) => (err += String(d)));
    p.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

/** `--watch` in its own process group, so the stop takes its curl and sleep too. */
function watch(extra: Record<string, string> = {}) {
  const p = spawn("bash", [SCRIPT, "--watch"], {
    env: env(extra),
    detached: true,
  });
  const io = { out: "", err: "" };
  p.stdout.on("data", (d) => (io.out += String(d)));
  p.stderr.on("data", (d) => (io.err += String(d)));
  const exited = new Promise((r) => p.on("exit", r));
  return {
    io,
    stop: async () => {
      try {
        process.kill(-p.pid!, "SIGTERM");
      } catch {
        // already gone
      }
      await exited;
    },
  };
}

const secret = () => path.join(egress, "secrets", "CLANKER_API_KEY");
const argv = () =>
  fs.existsSync(path.join(dir, "argv"))
    ? fs.readFileSync(path.join(dir, "argv"), "utf8")
    : "";

function expectNoLeak(...texts: string[]): void {
  for (const t of [...texts, argv()])
    for (const v of [VALUE, FALLBACK, CAP, KEY]) assert.ok(!t.includes(v), t);
}

maybe("factory-pod-connections --once", () => {
  it("bash -n clean; a usage error is exit 2", async () => {
    assert.equal(spawnSync("bash", ["-n", SCRIPT]).status, 0);
    assert.equal((await run([])).code, 2);
  });

  it("connected: the file is written 0400 with the value byte for byte, ONE reload with the key, one line naming the bearer — and no value or credential on argv, stdout or stderr", async () => {
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    const r = await run(["--once"]);
    assert.equal(r.code, 0);
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
    assert.equal((fs.statSync(secret()).mode & 0o777).toString(8), "400");
    assert.deepEqual(reloads, [{ authorization: `Bearer ${KEY}` }]);
    assert.equal(r.out, "connections: CLANKER_API_KEY connected\n");
    assert.equal(r.err, "");
    // The capability, as factory-gateway sends it, from stdin.
    assert.equal(reads.length, 1);
    assert.equal(reads[0]!.url, "/broker/connections");
    assert.equal(reads[0]!.headers.authorization, `Bearer ${CAP}`);
    assert.equal(reads[0]!.headers["x-factory-subject"], "github:42");
    const repositories = reads[0]!.headers["x-factory-repos"];
    assert.equal(repositories, "clankerlabs/hq");
    assert.match(argv(), /^curl .*--config - /m);
    expectNoLeak(r.out, r.err);
    // `net` trusts the proxy's CA in its system store (main_net), so the call
    // carries no trust plumbing of its own.
    assert.ok(!argv().includes("--cacert"));
    // No temp file is left in the proxy's directory.
    assert.deepEqual(fs.readdirSync(path.join(egress, "secrets")), [
      "CLANKER_API_KEY",
    ]);

    // The same answer again: nothing written, no reload, nothing said.
    const again = await run(["--once"]);
    assert.deepEqual(again, { code: 0, out: "", err: "" });
    assert.equal(reloads.length, 1);
  });

  it("disconnected: the file is removed and the proxy reloaded (it caches a served value for good); with a fallback the store's value takes its place", async () => {
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    await run(["--once"]);
    setState({ connections: [] });
    const gone = await run(["--once"]);
    assert.equal(gone.code, 0);
    assert.equal(fs.existsSync(secret()), false);
    assert.equal(gone.out, "connections: CLANKER_API_KEY none\n");
    assert.equal(reloads.length, 2);

    fs.writeFileSync(
      path.join(egress, "fallback", "CLANKER_API_KEY"),
      FALLBACK,
      {
        mode: 0o400,
      },
    );
    const fb = await run(["--once"]);
    assert.equal(fb.code, 0);
    assert.equal(fs.readFileSync(secret(), "utf8"), FALLBACK);
    assert.equal(fb.out, "connections: CLANKER_API_KEY fallback\n");
    assert.equal(reloads.length, 3);
    // A connection wins over the fallback.
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    assert.equal(
      (await run(["--once"])).out,
      "connections: CLANKER_API_KEY connected\n",
    );
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
    expectNoLeak(gone.out, gone.err, fb.out, fb.err);
  });

  it("the broker unreadable: exit 1 with one warning; a bearer with no file gets its fallback, one with a file keeps it", async () => {
    fs.writeFileSync(
      path.join(egress, "fallback", "CLANKER_API_KEY"),
      FALLBACK,
    );
    setState({ status: 503 });
    const r = await run(["--once"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /the gateway answered HTTP 503; the fallback stands/);
    assert.equal(fs.readFileSync(secret(), "utf8"), FALLBACK);
    fs.chmodSync(secret(), 0o600);
    fs.writeFileSync(secret(), VALUE);
    const kept = await run(["--once"]);
    assert.equal(kept.code, 1);
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
    expectNoLeak(r.out, r.err, kept.out, kept.err);
  });

  it("no broker capability (a host without a gateway): the fallback or nothing, no request, exit 0", async () => {
    fs.writeFileSync(
      path.join(egress, "fallback", "CLANKER_API_KEY"),
      FALLBACK,
    );
    const r = await run(["--once"], { FACTORY_BROKER_SECRET: "" });
    assert.equal(r.code, 0);
    assert.equal(reads.length, 0);
    assert.equal(fs.readFileSync(secret(), "utf8"), FALLBACK);
  });

  it("the proxy refuses the reload (a wrong key): exit 3, the file is written anyway", async () => {
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    const r = await run(["--once"], {
      FACTORY_EGRESS_MANAGEMENT_KEY: "wrong-key-0123456789",
    });
    assert.equal(r.code, 3);
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
    assert.match(r.err, /did not take the reload \(last answer '401'\)/);
    assert.ok(reloads.length > 1); // retried
    expectNoLeak(r.out, r.err);
  });

  it("a map without servers does nothing; a malformed server or bearer name is refused, never used as a path", async () => {
    fs.writeFileSync(path.join(egress, "connect.json"), '{"servers":[]}');
    assert.deepEqual(await run(["--once"]), { code: 0, out: "", err: "" });
    assert.equal(reads.length, 0);
    fs.writeFileSync(
      path.join(egress, "connect.json"),
      JSON.stringify({ servers: [{ name: "x", bearer: "../../etc/passwd" }] }),
    );
    setState({ connections: [{ name: "x", value: VALUE }] });
    const r = await run(["--once"]);
    assert.ok(r.err.includes("refusing bearer"), r.err);
    assert.deepEqual(fs.readdirSync(path.join(egress, "secrets")), []);
  });
});

maybe("factory-pod-connections --watch", () => {
  it("long-polls with since=<version>&wait: a connect and a disconnect while it runs each land in the file within the poll, each with ONE reload; nothing leaks", async () => {
    const w = watch();
    try {
      // The first read takes the version; the next is held.
      await waitFor(() => reads.some((r) => r.url.includes("since=1&wait=2")));
      assert.equal(reloads.length, 0);
      setState({ connections: [{ name: "clanker", value: VALUE }] });
      await waitFor(() => fs.existsSync(secret()) && reloads.length === 1);
      assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
      await waitFor(() => reads.some((r) => r.url.includes("since=2&wait=2")));
      setState({ connections: [] });
      await waitFor(() => !fs.existsSync(secret()) && reloads.length === 2);
      // An unchanged answer (the wait ran out) changes nothing.
      const before = reads.length;
      await waitFor(() => reads.length >= before + 2, { timeoutMs: 8_000 });
      assert.equal(reloads.length, 2);
    } finally {
      await w.stop();
    }
    const { out, err } = w.io;
    assert.equal(
      out,
      "connections: CLANKER_API_KEY connected\nconnections: CLANKER_API_KEY none\n",
    );
    expectNoLeak(out, err);
  });

  it("the broker down: one warning per outage, backs off, applies the fallback, recovers when it answers again", async () => {
    fs.writeFileSync(
      path.join(egress, "fallback", "CLANKER_API_KEY"),
      FALLBACK,
    );
    setState({ status: 502 });
    const w = watch();
    try {
      await waitFor(() => reads.length >= 3);
      assert.equal(fs.readFileSync(secret(), "utf8"), FALLBACK);
      assert.equal(w.io.err.match(/HTTP 502/g)?.length, 1);
      setState({
        status: 200,
        connections: [{ name: "clanker", value: VALUE }],
      });
      await waitFor(() => fs.readFileSync(secret(), "utf8") === VALUE);
    } finally {
      await w.stop();
    }
    const { out, err } = w.io;
    assert.ok(out.includes("connections: the gateway answers again"), out);
    expectNoLeak(out, err);
  });
});

// ── revocation fails closed ───────────────────────────────────────────
const HOUR = 3600;
const stateDir = () => path.join(egress, ".state");
const credState = () => {
  try {
    return fs
      .readFileSync(path.join(stateDir(), "CLANKER_API_KEY.state"), "utf8")
      .trim();
  } catch {
    return "";
  }
};
const backdateSince = (seconds: number) =>
  fs.writeFileSync(
    path.join(stateDir(), "CLANKER_API_KEY.since"),
    `${Math.floor(Date.now() / 1000) - seconds}\n`,
  );
const fallback = () =>
  fs.writeFileSync(path.join(egress, "fallback", "CLANKER_API_KEY"), FALLBACK, {
    mode: 0o400,
  });

maybe("factory-pod-connections: revocation fails closed", () => {
  async function connected(): Promise<void> {
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    assert.equal((await run(["--once"])).code, 0);
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
  }

  it("a connected value is CONNECTED in the recorded state", async () => {
    await connected();
    assert.equal(credState(), "CONNECTED");
  });

  it("the gateway REFUSES the capability (401 with its refusal, a rotated broker secret): the value is cleared NOW and the proxy reloaded", async () => {
    await connected();
    setState({ status: 401 });
    const r = await run(["--once"]);
    assert.equal(fs.existsSync(secret()), false);
    assert.equal(reloads.length, 2);
    assert.equal(credState(), "REVOKED");
    assert.equal(r.out, "connections: CLANKER_API_KEY none\n");
    expectNoLeak(r.out, r.err);
  });

  it("a 403 refusal clears too, and the store's fallback takes the value's place", async () => {
    await connected();
    fallback();
    setState({ status: 403 });
    await run(["--once"]);
    assert.equal(fs.readFileSync(secret(), "utf8"), FALLBACK);
    assert.equal(credState(), "REVOKED");
  });

  it("a 401/403 that is NOT the gateway's (an edge page, no refusal stage) is unknown: the value is kept", async () => {
    await connected();
    setState({ status: 403, edge: true });
    const r = await run(["--once"]);
    assert.equal(r.code, 1);
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
    assert.equal(credState(), "UNKNOWN");
  });

  it("an outage keeps the last value for 24 hours from when it began, then clears it", async () => {
    await connected();
    setState({ status: 503 });
    await run(["--once"]);
    assert.equal(credState(), "UNKNOWN");
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
    // 23 hours into the outage: still kept (and not re-armed by the retry).
    backdateSince(23 * HOUR);
    await run(["--once"]);
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
    assert.equal(credState(), "UNKNOWN");
    // Past 24 hours: cleared, the proxy reloaded.
    backdateSince(25 * HOUR);
    const before = reloads.length;
    const r = await run(["--once"]);
    assert.equal(fs.existsSync(secret()), false);
    assert.equal(reloads.length, before + 1);
    assert.equal(credState(), "NONE");
    expectNoLeak(r.out, r.err);
  });

  it("an expired outage falls back to the store's value, which is not the gateway's to revoke", async () => {
    await connected();
    fallback();
    setState({ status: 502 });
    await run(["--once"]);
    backdateSince(25 * HOUR);
    await run(["--once"]);
    assert.equal(fs.readFileSync(secret(), "utf8"), FALLBACK);
    assert.equal(credState(), "NONE");
  });

  it("the gateway coming back ends the outage and re-arms the clock", async () => {
    await connected();
    setState({ status: 503 });
    await run(["--once"]);
    backdateSince(23 * HOUR);
    setState({
      status: 200,
      connections: [{ name: "clanker", value: VALUE }],
    });
    await run(["--once"]);
    assert.equal(credState(), "CONNECTED");
    setState({ status: 503 });
    await run(["--once"]);
    backdateSince(HOUR);
    await run(["--once"]);
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
  });

  it("a value from an earlier image (no recorded state) is adopted as UNKNOWN: kept for at most 24 hours", async () => {
    fs.writeFileSync(secret(), VALUE, { mode: 0o400 });
    setState({ status: 503 });
    await run(["--once"]);
    assert.equal(credState(), "UNKNOWN");
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
    backdateSince(25 * HOUR);
    await run(["--once"]);
    assert.equal(fs.existsSync(secret()), false);
  });

  it("--watch clears an outage's value by itself once the 24 hours pass", async () => {
    await connected();
    setState({ status: 503 });
    await run(["--once"]);
    backdateSince(25 * HOUR);
    const w = watch();
    try {
      await waitFor(() => !fs.existsSync(secret()));
    } finally {
      await w.stop();
    }
    expectNoLeak(w.io.out, w.io.err);
  });
});

// ── the machine, as a table ─────────────────────────────────────────────────
const STATES = ["NONE", "CONNECTED", "UNKNOWN", "REVOKED"] as const;
const EVENTS = ["value", "absent", "refused", "unreachable", "expire"] as const;
const REFUSED = "refused";
const TABLE: Record<string, Record<string, string>> = {
  NONE: {
    value: "CONNECTED",
    absent: "NONE",
    refused: "REVOKED",
    unreachable: "NONE",
    expire: REFUSED,
  },
  CONNECTED: {
    value: "CONNECTED",
    absent: "REVOKED",
    refused: "REVOKED",
    unreachable: "UNKNOWN",
    expire: REFUSED,
  },
  UNKNOWN: {
    value: "CONNECTED",
    absent: "REVOKED",
    refused: "REVOKED",
    unreachable: "UNKNOWN",
    expire: "NONE",
  },
  REVOKED: {
    value: "CONNECTED",
    absent: "REVOKED",
    refused: "REVOKED",
    unreachable: "REVOKED",
    expire: REFUSED,
  },
};

maybe("pod_credential machine: every (state, event) pair is decided", () => {
  for (const s of STATES) {
    for (const e of EVENTS) {
      it(`${s} + ${e} -> ${TABLE[s]![e]}`, () => {
        const r = spawnSync(
          "bash",
          ["-c", `. '${SCRIPT}'\ncredential_transition ${s} ${e}`],
          {
            env: { ...process.env, FACTORY_ENTRYPOINT_SOURCED: "1" },
            encoding: "utf8",
          },
        );
        if (TABLE[s]![e] === REFUSED) {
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

  it("the script's header documents every state and event", () => {
    const head = fs.readFileSync(SCRIPT, "utf8").slice(0, 9000);
    for (const w of [...STATES, ...EVENTS]) assert.ok(head.includes(w), head);
  });

  it("every state has a way out (liveness)", () => {
    for (const s of STATES) {
      const exits = EVENTS.filter(
        (e) => TABLE[s]![e] !== REFUSED && TABLE[s]![e] !== s,
      );
      assert.ok(exits.length > 0);
    }
  });
});

maybe("factory-pod-connections: a state directory it cannot write", () => {
  it("an unwritable state directory warns but never changes what the files do, and a repeat run stays idempotent for the value", async () => {
    // A file where the directory should be: nothing can be recorded.
    fs.writeFileSync(path.join(egress, ".state"), "in the way");
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    const first = await run(["--once"]);
    assert.equal(first.code, 0);
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
    const second = await run(["--once"]);
    assert.equal(second.code, 0);
    assert.equal(second.out, "");
    assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
  });
});

// ── the proxy's reload is OWED until it is taken ─────────────────────
maybe(
  "egress_reload machine: a reload the proxy did not take is owed, across passes and restarts",
  () => {
    it("a reload the proxy refused is retried by the NEXT pass even though nothing changed (it is not forgotten: exit 3 once, then silence)", async () => {
      setState({ connections: [{ name: "clanker", value: VALUE }] });
      const bad = await run(["--once"], {
        FACTORY_EGRESS_MANAGEMENT_KEY: "wrong-key-0123456789",
      });
      assert.equal(bad.code, 3);
      assert.equal(fs.readFileSync(secret(), "utf8"), VALUE);
      const owed = path.join(egress, ".state", "reload.state");
      assert.equal(fs.readFileSync(owed, "utf8"), "OWED\n");
      reloads.length = 0;
      // Same broker answer, the file is already right, the proxy now takes the key:
      const good = await run(["--once"]);
      assert.deepEqual(
        { code: good.code, err: good.err },
        { code: 0, err: "" },
      );
      assert.deepEqual(reloads, [{ authorization: `Bearer ${KEY}` }]);
      assert.equal(fs.readFileSync(owed, "utf8"), "CLEAN\n");
      // …and then it is paid: nothing more.
      reloads.length = 0;
      assert.equal((await run(["--once"])).code, 0);
      assert.equal(reloads.length, 0);
    });

    it("--watch started while a reload is owed (a restarted loop) pays it before anything else changes", async () => {
      setState({ connections: [{ name: "clanker", value: VALUE }] });
      await run(["--once"], {
        FACTORY_EGRESS_MANAGEMENT_KEY: "wrong-key-0123456789",
      });
      reloads.length = 0;
      const w = watch();
      try {
        await waitFor(() => reloads.length >= 1);
        assert.deepEqual(reloads[0], { authorization: `Bearer ${KEY}` });
        await waitFor(
          () =>
            fs.readFileSync(
              path.join(egress, ".state", "reload.state"),
              "utf8",
            ) === "CLEAN\n",
        );
      } finally {
        await w.stop();
      }
    });

    const RSTATES = ["CLEAN", "OWED"];
    const REVENTS = ["changed", "reloaded", "reload_failed"];
    const RTABLE: Record<string, Record<string, string>> = {
      CLEAN: { changed: "OWED", reloaded: "refused", reload_failed: "refused" },
      OWED: { changed: "OWED", reloaded: "CLEAN", reload_failed: "OWED" },
    };
    for (const s of RSTATES) {
      for (const e of REVENTS) {
        it(`reload ${s} + ${e} -> ${RTABLE[s]![e]}`, () => {
          const r = spawnSync(
            "bash",
            ["-c", `. '${SCRIPT}'\nreload_transition ${s} ${e}`],
            {
              env: { ...process.env, FACTORY_ENTRYPOINT_SOURCED: "1" },
              encoding: "utf8",
            },
          );
          if (RTABLE[s]![e] === "refused") {
            assert.equal(r.status, 1);
            assert.equal(r.stdout, "");
          } else {
            assert.deepEqual(
              { status: r.status, out: r.stdout.trim() },
              {
                status: 0,
                out: RTABLE[s]![e],
              },
            );
          }
        });
      }
    }

    it("the header documents the reload machine's states and events; each has a way out", () => {
      const head = fs.readFileSync(SCRIPT, "utf8").slice(0, 12000);
      for (const w of [...RSTATES, ...REVENTS])
        assert.ok(head.includes(w), head);
      for (const s of RSTATES)
        assert.ok(
          REVENTS.filter(
            (e) => RTABLE[s]![e] !== "refused" && RTABLE[s]![e] !== s,
          ).length > 0,
        );
    });
  },
);

maybe("factory-pod-connections: the addresses a person allowed", () => {
  const live = () =>
    JSON.parse(
      fs.readFileSync(path.join(egress, "config", "proxy.yaml"), "utf8"),
    ).transforms[0].config.domains as string[];
  const HOUR = 60 * 60 * 1000;

  beforeEach(() => {
    fs.writeFileSync(
      path.join(egress, "connect.json"),
      JSON.stringify({ servers: [], addresses: true }),
    );
    fs.writeFileSync(
      path.join(egress, "proxy.yaml"),
      `${JSON.stringify(
        {
          transforms: [
            { name: "allowlist", config: { domains: ["github.com"] } },
            { name: "secrets", config: { secrets: [] } },
          ],
        },
        null,
        2,
      )}\n`,
    );
  });

  it("one allowed is on the proxy's list after one reload, and off it once stopped", async () => {
    state.addresses = [{ host: "api.stripe.com", until: Date.now() + HOUR }];
    const on = await run(["--once"]);
    assert.equal(on.code, 0, on.err);
    assert.match(on.out, /^connections: addresses api\.stripe\.com$/m);
    assert.deepEqual(live(), ["github.com", "api.stripe.com"]);
    assert.equal(reloads.length, 1);
    assert.equal((await run(["--once"])).out, "");
    assert.equal(reloads.length, 1, "nothing changed, no reload");
    state.addresses = [];
    assert.match((await run(["--once"])).out, /addresses none/);
    assert.deepEqual(live(), ["github.com"]);
    assert.equal(reloads.length, 2);
    expectNoLeak(on.out, on.err);
  });

  it("the hour ends with the gateway away; until then it stays", async () => {
    state.addresses = [{ host: "api.stripe.com", until: Date.now() + 2500 }];
    await run(["--once"]);
    setState({ status: 503 });
    assert.equal((await run(["--once"])).code, 1);
    assert.deepEqual(live(), ["github.com", "api.stripe.com"]);
    const w = watch();
    try {
      await waitFor(() => live().length === 1);
      await waitFor(() => reloads.length === 2);
    } finally {
      await w.stop();
    }
  });

  it("the gateway's refusal ends them at once", async () => {
    state.addresses = [{ host: "api.stripe.com", until: Date.now() + HOUR }];
    await run(["--once"]);
    setState({ status: 403 });
    await run(["--once"]);
    assert.deepEqual(live(), ["github.com"]);
  });

  it("what is no host name never reaches the proxy's list", async () => {
    state.addresses = [
      { host: "*.com", until: Date.now() + HOUR },
      { host: 'a"b', until: Date.now() + HOUR },
    ];
    await run(["--once"]);
    assert.deepEqual(live(), ["github.com"]);
  });
});
