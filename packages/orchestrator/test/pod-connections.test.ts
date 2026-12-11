/**
 * `images/bin/factory-pod-connections`, EXECUTED: the pod's
 * `net` keeps a connected credential live in the egress proxy. A stub broker
 * (`GET /broker/connections`, the long-poll included) and a stub of the
 * proxy's management API (`POST /v1/reload`, the per-pod key) run in this
 * process; `curl`, `jq`, `cp` and `mv` are wrapped to record their argv, so
 * the test can show no value ever reaches a command line, stdout or stderr.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.resolve(
  __dirname,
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
    }),
  );
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pod-connections-"));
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
    FACTORY_STATE_LIB: path.resolve(__dirname, "../../../images/lib/state.sh"),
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
    for (const v of [VALUE, FALLBACK, CAP, KEY]) expect(t).not.toContain(v);
}

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}

maybe("factory-pod-connections --once", () => {
  it("bash -n clean; a usage error is exit 2", async () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect((await run([])).code).toBe(2);
  });

  it("connected: the file is written 0400 with the value byte for byte, ONE reload with the key, one line naming the bearer — and no value or credential on argv, stdout or stderr", async () => {
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    const r = await run(["--once"]);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
    expect((fs.statSync(secret()).mode & 0o777).toString(8)).toBe("400");
    expect(reloads).toEqual([{ authorization: `Bearer ${KEY}` }]);
    expect(r.out).toBe("connections: CLANKER_API_KEY connected\n");
    expect(r.err).toBe("");
    // The capability, as factory-gateway sends it, from stdin.
    expect(reads).toHaveLength(1);
    expect(reads[0]!.url).toBe("/broker/connections");
    expect(reads[0]!.headers.authorization).toBe(`Bearer ${CAP}`);
    expect(reads[0]!.headers["x-factory-subject"]).toBe("github:42");
    expect(reads[0]!.headers["x-factory-repos"]).toBe("clankerlabs/hq");
    expect(argv()).toMatch(/^curl .*--config - /m);
    expectNoLeak(r.out, r.err);
    // `net` trusts the proxy's CA in its system store (main_net), so the call
    // carries no trust plumbing of its own.
    expect(argv()).not.toContain("--cacert");
    // No temp file is left in the proxy's directory.
    expect(fs.readdirSync(path.join(egress, "secrets"))).toEqual([
      "CLANKER_API_KEY",
    ]);

    // The same answer again: nothing written, no reload, nothing said.
    const again = await run(["--once"]);
    expect(again).toEqual({ code: 0, out: "", err: "" });
    expect(reloads).toHaveLength(1);
  });

  it("disconnected: the file is removed and the proxy reloaded (it caches a served value for good); with a fallback the store's value takes its place", async () => {
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    await run(["--once"]);
    setState({ connections: [] });
    const gone = await run(["--once"]);
    expect(gone.code).toBe(0);
    expect(fs.existsSync(secret())).toBe(false);
    expect(gone.out).toBe("connections: CLANKER_API_KEY none\n");
    expect(reloads).toHaveLength(2);

    fs.writeFileSync(
      path.join(egress, "fallback", "CLANKER_API_KEY"),
      FALLBACK,
      {
        mode: 0o400,
      },
    );
    const fb = await run(["--once"]);
    expect(fb.code).toBe(0);
    expect(fs.readFileSync(secret(), "utf8")).toBe(FALLBACK);
    expect(fb.out).toBe("connections: CLANKER_API_KEY fallback\n");
    expect(reloads).toHaveLength(3);
    // A connection wins over the fallback.
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    expect((await run(["--once"])).out).toBe(
      "connections: CLANKER_API_KEY connected\n",
    );
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
    expectNoLeak(gone.out, gone.err, fb.out, fb.err);
  });

  it("the broker unreadable: exit 1 with one warning; a bearer with no file gets its fallback, one with a file keeps it", async () => {
    fs.writeFileSync(
      path.join(egress, "fallback", "CLANKER_API_KEY"),
      FALLBACK,
    );
    setState({ status: 503 });
    const r = await run(["--once"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/the gateway answered HTTP 503; the fallback stands/);
    expect(fs.readFileSync(secret(), "utf8")).toBe(FALLBACK);
    fs.chmodSync(secret(), 0o600);
    fs.writeFileSync(secret(), VALUE);
    const kept = await run(["--once"]);
    expect(kept.code).toBe(1);
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
    expectNoLeak(r.out, r.err, kept.out, kept.err);
  });

  it("no broker capability (a host without a gateway): the fallback or nothing, no request, exit 0", async () => {
    fs.writeFileSync(
      path.join(egress, "fallback", "CLANKER_API_KEY"),
      FALLBACK,
    );
    const r = await run(["--once"], { FACTORY_BROKER_SECRET: "" });
    expect(r.code).toBe(0);
    expect(reads).toHaveLength(0);
    expect(fs.readFileSync(secret(), "utf8")).toBe(FALLBACK);
  });

  it("the proxy refuses the reload (a wrong key): exit 3, the file is written anyway", async () => {
    setState({ connections: [{ name: "clanker", value: VALUE }] });
    const r = await run(["--once"], {
      FACTORY_EGRESS_MANAGEMENT_KEY: "wrong-key-0123456789",
    });
    expect(r.code).toBe(3);
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
    expect(r.err).toMatch(/did not take the reload \(last answer '401'\)/);
    expect(reloads.length).toBeGreaterThan(1); // retried
    expectNoLeak(r.out, r.err);
  }, 20_000);

  it("a map without servers does nothing; a malformed server or bearer name is refused, never used as a path", async () => {
    fs.writeFileSync(path.join(egress, "connect.json"), '{"servers":[]}');
    expect(await run(["--once"])).toEqual({ code: 0, out: "", err: "" });
    expect(reads).toHaveLength(0);
    fs.writeFileSync(
      path.join(egress, "connect.json"),
      JSON.stringify({ servers: [{ name: "x", bearer: "../../etc/passwd" }] }),
    );
    setState({ connections: [{ name: "x", value: VALUE }] });
    const r = await run(["--once"]);
    expect(r.err).toContain("refusing bearer");
    expect(fs.readdirSync(path.join(egress, "secrets"))).toEqual([]);
  });
});

maybe("factory-pod-connections --watch", () => {
  it("long-polls with since=<version>&wait: a connect and a disconnect while it runs each land in the file within the poll, each with ONE reload; nothing leaks", async () => {
    const w = watch();
    try {
      // The first read takes the version; the next is held.
      await until(() => reads.some((r) => r.url.includes("since=1&wait=2")));
      expect(reloads).toHaveLength(0);
      setState({ connections: [{ name: "clanker", value: VALUE }] });
      await until(() => fs.existsSync(secret()) && reloads.length === 1);
      expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
      await until(() => reads.some((r) => r.url.includes("since=2&wait=2")));
      setState({ connections: [] });
      await until(() => !fs.existsSync(secret()) && reloads.length === 2);
      // An unchanged answer (the wait ran out) changes nothing.
      const before = reads.length;
      await until(() => reads.length >= before + 2, 8_000);
      expect(reloads).toHaveLength(2);
    } finally {
      await w.stop();
    }
    const { out, err } = w.io;
    expect(out).toBe(
      "connections: CLANKER_API_KEY connected\nconnections: CLANKER_API_KEY none\n",
    );
    expectNoLeak(out, err);
  }, 30_000);

  it("the broker down: one warning per outage, backs off, applies the fallback, recovers when it answers again", async () => {
    fs.writeFileSync(
      path.join(egress, "fallback", "CLANKER_API_KEY"),
      FALLBACK,
    );
    setState({ status: 502 });
    const w = watch();
    try {
      await until(() => reads.length >= 3);
      expect(fs.readFileSync(secret(), "utf8")).toBe(FALLBACK);
      expect(w.io.err.match(/HTTP 502/g)).toHaveLength(1);
      setState({
        status: 200,
        connections: [{ name: "clanker", value: VALUE }],
      });
      await until(() => fs.readFileSync(secret(), "utf8") === VALUE);
    } finally {
      await w.stop();
    }
    const { out, err } = w.io;
    expect(out).toContain("connections: the gateway answers again");
    expectNoLeak(out, err);
  }, 30_000);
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
    expect((await run(["--once"])).code).toBe(0);
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
  }

  it("a connected value is CONNECTED in the recorded state", async () => {
    await connected();
    expect(credState()).toBe("CONNECTED");
  });

  it("the gateway REFUSES the capability (401 with its refusal, a rotated broker secret): the value is cleared NOW and the proxy reloaded", async () => {
    await connected();
    setState({ status: 401 });
    const r = await run(["--once"]);
    expect(fs.existsSync(secret())).toBe(false);
    expect(reloads).toHaveLength(2);
    expect(credState()).toBe("REVOKED");
    expect(r.out).toBe("connections: CLANKER_API_KEY none\n");
    expectNoLeak(r.out, r.err);
  });

  it("a 403 refusal clears too, and the store's fallback takes the value's place", async () => {
    await connected();
    fallback();
    setState({ status: 403 });
    await run(["--once"]);
    expect(fs.readFileSync(secret(), "utf8")).toBe(FALLBACK);
    expect(credState()).toBe("REVOKED");
  });

  it("a 401/403 that is NOT the gateway's (an edge page, no refusal stage) is unknown: the value is kept", async () => {
    await connected();
    setState({ status: 403, edge: true });
    const r = await run(["--once"]);
    expect(r.code).toBe(1);
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
    expect(credState()).toBe("UNKNOWN");
  });

  it("an outage keeps the last value for 24 hours from when it began, then clears it", async () => {
    await connected();
    setState({ status: 503 });
    await run(["--once"]);
    expect(credState()).toBe("UNKNOWN");
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
    // 23 hours into the outage: still kept (and not re-armed by the retry).
    backdateSince(23 * HOUR);
    await run(["--once"]);
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
    expect(credState()).toBe("UNKNOWN");
    // Past 24 hours: cleared, the proxy reloaded.
    backdateSince(25 * HOUR);
    const before = reloads.length;
    const r = await run(["--once"]);
    expect(fs.existsSync(secret())).toBe(false);
    expect(reloads.length).toBe(before + 1);
    expect(credState()).toBe("NONE");
    expectNoLeak(r.out, r.err);
  });

  it("an expired outage falls back to the store's value, which is not the gateway's to revoke", async () => {
    await connected();
    fallback();
    setState({ status: 502 });
    await run(["--once"]);
    backdateSince(25 * HOUR);
    await run(["--once"]);
    expect(fs.readFileSync(secret(), "utf8")).toBe(FALLBACK);
    expect(credState()).toBe("NONE");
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
    expect(credState()).toBe("CONNECTED");
    setState({ status: 503 });
    await run(["--once"]);
    backdateSince(HOUR);
    await run(["--once"]);
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
  });

  it("a value from an earlier image (no recorded state) is adopted as UNKNOWN: kept for at most 24 hours", async () => {
    fs.writeFileSync(secret(), VALUE, { mode: 0o400 });
    setState({ status: 503 });
    await run(["--once"]);
    expect(credState()).toBe("UNKNOWN");
    expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
    backdateSince(25 * HOUR);
    await run(["--once"]);
    expect(fs.existsSync(secret())).toBe(false);
  });

  it("--watch clears an outage's value by itself once the 24 hours pass", async () => {
    await connected();
    setState({ status: 503 });
    await run(["--once"]);
    backdateSince(25 * HOUR);
    const w = watch();
    try {
      await until(() => !fs.existsSync(secret()));
    } finally {
      await w.stop();
    }
    expectNoLeak(w.io.out, w.io.err);
  }, 30_000);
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
          expect(r.status).toBe(1);
          expect(r.stdout).toBe("");
        } else {
          expect({ status: r.status, out: r.stdout.trim() }).toEqual({
            status: 0,
            out: TABLE[s]![e],
          });
        }
      });
    }
  }

  it("the script's header documents every state and event", () => {
    const head = fs.readFileSync(SCRIPT, "utf8").slice(0, 9000);
    for (const w of [...STATES, ...EVENTS]) expect(head).toContain(w);
  });

  it("every state has a way out (liveness)", () => {
    for (const s of STATES) {
      const exits = EVENTS.filter(
        (e) => TABLE[s]![e] !== REFUSED && TABLE[s]![e] !== s,
      );
      expect(exits.length).toBeGreaterThan(0);
    }
  });
});

// ── the state library is found where the image, or a bare checkout, has it ──
// CI's egress smoke runs this script from a checkout mounted at /images in a
// plain container, where /usr/local/lib/factory/state.sh does not exist: the
// state was not recorded ("could not record ... as CONNECTED") and a repeat run
// was not silent.
function runScript(
  script: string,
  extra: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn("bash", [script, "--once"], { env: env(extra) });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += String(d)));
    p.stderr.on("data", (d) => (err += String(d)));
    p.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

maybe(
  "factory-pod-connections: where the state library lives (CI smoke)",
  () => {
    const repoScript = SCRIPT;

    async function connectTwice(script: string, extra: Record<string, string>) {
      setState({ connections: [{ name: "clanker", value: VALUE }] });
      const first = await runScript(script, extra);
      const second = await runScript(script, extra);
      return { first, second };
    }

    it("a checkout's images/bin finds images/lib/state.sh beside it: the state is recorded and a repeat run is silent", async () => {
      // FACTORY_STATE_LIB empty = unset; /usr/local/lib/factory has no copy here.
      const { first, second } = await connectTwice(repoScript, {
        FACTORY_STATE_LIB: "",
      });
      expect(first.out).toBe("connections: CLANKER_API_KEY connected\n");
      expect(first.err).toBe("");
      expect(credState()).toBe("CONNECTED");
      expect(second).toEqual({ code: 0, out: "", err: "" });
    });

    it("a script with no library anywhere still records the state and stays silent on a repeat", async () => {
      const lone = path.join(dir, "lone", "factory-pod-connections");
      fs.mkdirSync(path.dirname(lone));
      fs.copyFileSync(repoScript, lone);
      const { first, second } = await connectTwice(lone, {
        FACTORY_STATE_LIB: "",
      });
      expect(first.err).toBe("");
      expect(credState()).toBe("CONNECTED");
      expect(second).toEqual({ code: 0, out: "", err: "" });
      // And the outage clock still works on the fallback.
      setState({ status: 503 });
      await runScript(lone, { FACTORY_STATE_LIB: "" });
      expect(credState()).toBe("UNKNOWN");
      backdateSince(25 * HOUR);
      await runScript(lone, { FACTORY_STATE_LIB: "" });
      expect(fs.existsSync(secret())).toBe(false);
    });

    it("an unwritable state directory warns but never changes what the files do, and a repeat run stays idempotent for the value", async () => {
      // A file where the directory should be: nothing can be recorded.
      fs.writeFileSync(path.join(egress, ".state"), "in the way");
      setState({ connections: [{ name: "clanker", value: VALUE }] });
      const first = await runScript(repoScript, { FACTORY_STATE_LIB: "" });
      expect(first.code).toBe(0);
      expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
      const second = await runScript(repoScript, { FACTORY_STATE_LIB: "" });
      expect(second.code).toBe(0);
      expect(second.out).toBe("");
      expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
    });
  },
);

// ── the proxy's reload is OWED until it is taken ─────────────────────
maybe(
  "egress_reload machine: a reload the proxy did not take is owed, across passes and restarts",
  () => {
    it("a reload the proxy refused is retried by the NEXT pass even though nothing changed (it is not forgotten: exit 3 once, then silence)", async () => {
      setState({ connections: [{ name: "clanker", value: VALUE }] });
      const bad = await run(["--once"], {
        FACTORY_EGRESS_MANAGEMENT_KEY: "wrong-key-0123456789",
      });
      expect(bad.code).toBe(3);
      expect(fs.readFileSync(secret(), "utf8")).toBe(VALUE);
      const owed = path.join(egress, ".state", "reload.state");
      expect(fs.readFileSync(owed, "utf8")).toBe("OWED\n");
      reloads.length = 0;
      // Same broker answer, the file is already right, the proxy now takes the key:
      const good = await run(["--once"]);
      expect({ code: good.code, err: good.err }).toEqual({ code: 0, err: "" });
      expect(reloads).toEqual([{ authorization: `Bearer ${KEY}` }]);
      expect(fs.readFileSync(owed, "utf8")).toBe("CLEAN\n");
      // …and then it is paid: nothing more.
      reloads.length = 0;
      expect((await run(["--once"])).code).toBe(0);
      expect(reloads).toHaveLength(0);
    }, 30_000);

    it("--watch started while a reload is owed (a restarted loop) pays it before anything else changes", async () => {
      setState({ connections: [{ name: "clanker", value: VALUE }] });
      await run(["--once"], {
        FACTORY_EGRESS_MANAGEMENT_KEY: "wrong-key-0123456789",
      });
      reloads.length = 0;
      const w = watch();
      try {
        await until(() => reloads.length >= 1);
        expect(reloads[0]).toEqual({ authorization: `Bearer ${KEY}` });
        await until(
          () =>
            fs.readFileSync(
              path.join(egress, ".state", "reload.state"),
              "utf8",
            ) === "CLEAN\n",
        );
      } finally {
        await w.stop();
      }
    }, 30_000);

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
            expect(r.status).toBe(1);
            expect(r.stdout).toBe("");
          } else {
            expect({ status: r.status, out: r.stdout.trim() }).toEqual({
              status: 0,
              out: RTABLE[s]![e],
            });
          }
        });
      }
    }

    it("the header documents the reload machine's states and events; each has a way out", () => {
      const head = fs.readFileSync(SCRIPT, "utf8").slice(0, 12000);
      for (const w of [...RSTATES, ...REVENTS]) expect(head).toContain(w);
      for (const s of RSTATES)
        expect(
          REVENTS.filter(
            (e) => RTABLE[s]![e] !== "refused" && RTABLE[s]![e] !== s,
          ).length,
        ).toBeGreaterThan(0);
    });
  },
);
