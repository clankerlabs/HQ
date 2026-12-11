/**
 * The pod's public switch is ONE intent applied in order, run through the
 * REAL `factory-pod-select`, `factory-pod-front`, `factory-select` and the
 * entrypoint's `pod_select_loop` / `recover_selection`, with fakes for what a
 * test cannot have: the front door's iptables, the member's sshd (a listener),
 * the routes file (a plain directory) and a crash (a SIGKILL at a named step).
 *
 *  - after a crash at ANY step the three artifacts (the apex file, :22 as the
 *    record names it, `selected`) agree once recovery has run;
 *  - a step that fails is undone, not half applied, and the machine rests;
 *  - the front door chain is replaced in ONE restore transaction (never `-F`
 *    then `-A`) and its marker is removed whenever an apply fails;
 *  - the single request slot is a queue: each request is applied in order and
 *    each requester gets its own answer;
 *  - the machine (`selection_transition`) is a table: every (state, event)
 *    pair is decided here, so a new state or event cannot ship undecided.
 */
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  jest,
} from "@jest/globals";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..", "..");
const BIN = path.join(ROOT, "images", "bin");
const ENTRYPOINT = path.join(ROOT, "images", "entrypoint.sh");
const STATE_LIB = path.join(ROOT, "images", "lib", "state.sh");
const SELECT = path.join(BIN, "factory-pod-select");
const FRONT = path.join(BIN, "factory-pod-front");
const SELECT_CLIENT = path.join(BIN, "factory-select");
const POD_FIXTURE = path.join(
  __dirname,
  "fixtures",
  "entrypoint",
  "pod",
  "pod.json",
);

const haveTools = ["bash", "jq", "flock"].every(
  (t) => spawnSync("sh", ["-c", `command -v ${t}`]).status === 0,
);
const maybe = haveTools ? describe : describe.skip;
const PATH_ = process.env.PATH ?? "/usr/bin:/bin";
jest.setTimeout(60_000);

const read = (p: string) => fs.readFileSync(p, "utf8");

interface Pod {
  dir: string;
  host: string;
  dyn: string;
  state: string;
  requests: string;
  bin: string;
  record: string;
  helloPort: number;
  otherPort: number;
  run: (
    args: string[],
    env?: Record<string, string>,
  ) => ReturnType<typeof spawnSync>;
  disagreements: () => string[];
  machine: () => string;
  pending: () => string[];
  frontCalls: () => string[];
}

const servers: net.Server[] = [];
async function listener(): Promise<number> {
  const s = net.createServer();
  servers.push(s);
  await new Promise<void>((res) => s.listen(0, "127.0.0.1", res));
  return (s.address() as net.AddressInfo).port;
}

const HELLO_ROUTES = "# routes of hello\nhttp: {routers: {hello: {}}}\n";
const OTHER_ROUTES = "# routes of other\nhttp: {routers: {other: {}}}\n";

let dirs: string[] = [];

async function pod(selected: "acme/hello" | "acme/other"): Promise<Pod> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pod-select-"));
  dirs.push(dir);
  const host = path.join(dir, "pod-host");
  const dyn = path.join(dir, "dynamic");
  const state = path.join(dir, "state");
  const requests = path.join(dir, "requests");
  const bin = path.join(dir, "bin");
  for (const d of [path.join(host, "routes"), dyn, state, requests, bin])
    fs.mkdirSync(d, { recursive: true });
  const helloPort = await listener();
  const otherPort = await listener();
  const rec = JSON.parse(read(POD_FIXTURE));
  rec.repos[0].sshPort = helloPort;
  rec.repos[1].sshPort = otherPort;
  const sel = rec.repos.find((r: { slug: string }) => r.slug === selected);
  rec.selected = selected;
  rec.repo = {
    url: `https://github.com/${selected}`,
    slug: selected,
    name: sel.name,
  };
  rec.pod.frontDoor.target = sel.sshPort;
  const record = path.join(host, "container.json");
  fs.writeFileSync(record, JSON.stringify(rec, null, 2));
  fs.writeFileSync(path.join(host, "routes", "hello.yml"), HELLO_ROUTES);
  fs.writeFileSync(path.join(host, "routes", "other.yml"), OTHER_ROUTES);
  fs.writeFileSync(
    path.join(dyn, "dev-alice.yml"),
    selected === "acme/hello" ? HELLO_ROUTES : OTHER_ROUTES,
  );
  // The front door, faked: it records the port; `front.fail` makes it fail.
  fs.writeFileSync(
    path.join(bin, "factory-pod-front"),
    `#!/bin/sh\n[ ! -f '${dir}/front.fail' ] || exit 1\necho "$1" >> '${dir}/front.log'\n`,
    { mode: 0o755 },
  );
  const env = {
    PATH: `${bin}:${PATH_}`,
    FACTORY_POD_HOST_DIR: host,
    FACTORY_POD_DYNAMIC_DIR: dyn,
    FACTORY_POD_STATE_DIR: state,
    FACTORY_POD_TRAEFIK_URL: "",
    FACTORY_STATE_LIB: STATE_LIB,
  };
  const run: Pod["run"] = (args, extra = {}) =>
    spawnSync("bash", [SELECT, ...args], {
      env: { ...env, ...extra },
      encoding: "utf8",
    });
  const machine = () => {
    const f = path.join(state, "selection", "selection.state");
    return fs.existsSync(f) ? read(f).trim() : "IDLE";
  };
  const pending = () => {
    const d = path.join(state, "selection");
    return fs.existsSync(d)
      ? fs.readdirSync(d).filter((n) => n.endsWith(".intent"))
      : [];
  };
  const frontCalls = () => {
    const f = path.join(dir, "front.log");
    return fs.existsSync(f) ? read(f).trim().split("\n") : [];
  };
  /** The three artifacts of one decision, and where they differ (empty = agree). */
  const disagreements = () => {
    const r = JSON.parse(read(record));
    const m = r.repos.find((x: { slug: string }) => x.slug === r.selected);
    const apex = read(path.join(dyn, "dev-alice.yml"));
    const want = read(path.join(host, "routes", `${m.service}.yml`));
    const out: string[] = [];
    if (apex !== want) out.push(`apex is not ${m.service}'s routes`);
    if (r.pod.frontDoor.target !== m.sshPort)
      out.push(`front door target ${r.pod.frontDoor.target} != ${m.sshPort}`);
    if (r.repo.slug !== r.selected) out.push("repo != selected");
    return out;
  };
  return {
    dir,
    host,
    dyn,
    state,
    requests,
    bin,
    record,
    helloPort,
    otherPort,
    run,
    disagreements,
    machine,
    pending,
    frontCalls,
  };
}

const selectedOf = (p: Pod): string => JSON.parse(read(p.record)).selected;

beforeEach(() => {
  dirs = [];
});
afterEach(async () => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  await Promise.all(
    servers.splice(0).map((s) => new Promise((res) => s.close(res))),
  );
});

maybe(
  "selection: a crash at any step leaves three artifacts that agree",
  () => {
    const CASES: {
      at: string;
      state: string;
      after: "acme/hello" | "acme/other";
    }[] = [
      { at: "after-begin", state: "REQUESTED", after: "acme/other" },
      { at: "after-routes", state: "ROUTES_APPLIED", after: "acme/other" },
      { at: "after-front", state: "FRONT_DOOR_APPLIED", after: "acme/hello" },
      { at: "after-record", state: "FRONT_DOOR_APPLIED", after: "acme/hello" },
    ];

    it("the matrix is NOT vacuous: crashing mid-switch really does split the artifacts", async () => {
      const p = await pod("acme/other");
      const r = p.run(["hello"], {
        FACTORY_POD_SELECT_CRASH_AT: "after-routes",
      });
      expect(r.signal).toBe("SIGKILL");
      // the apex already shows hello, the record still says other
      expect(p.disagreements().length).toBeGreaterThan(0);
      expect(p.pending()).toEqual(["select.intent"]);
    });

    for (const c of CASES) {
      it(`killed ${c.at}: recovery finishes or reverts, then they agree and the machine rests`, async () => {
        const p = await pod("acme/other");
        const r = p.run(["hello"], { FACTORY_POD_SELECT_CRASH_AT: c.at });
        expect(r.signal).toBe("SIGKILL");
        expect(p.pending()).toEqual(["select.intent"]);
        const rec = p.run(["--recover"]);
        expect({ code: rec.status, err: rec.stderr }).toEqual({
          code: 0,
          err: "",
        });
        expect(p.disagreements()).toEqual([]);
        expect(selectedOf(p)).toBe(c.after);
        expect(p.pending()).toEqual([]);
        expect(["COMMITTED", "FAILED"]).toContain(p.machine());
        // recovery again changes nothing and says nothing
        const again = p.run(["--recover"]);
        expect({ code: again.status, out: again.stdout }).toEqual({
          code: 0,
          out: "",
        });
        expect(selectedOf(p)).toBe(c.after);
      });

      it(`killed ${c.at}: the NEXT switch settles the leftover first, then applies`, async () => {
        const p = await pod("acme/other");
        p.run(["hello"], { FACTORY_POD_SELECT_CRASH_AT: c.at });
        // state at the crash is the one the table says
        const ok = p.run(["other"]);
        expect({ code: ok.status, err: ok.stderr }).toEqual({
          code: 0,
          err: "",
        });
        expect(selectedOf(p)).toBe("acme/other");
        expect(p.disagreements()).toEqual([]);
        expect(p.pending()).toEqual([]);
        expect(p.machine()).toBe("COMMITTED");
      });
    }

    it("a crash with the state one step behind the artifacts is reverted (the intent's state is never trusted past the record)", async () => {
      const p = await pod("acme/other");
      p.run(["hello"], { FACTORY_POD_SELECT_CRASH_AT: "after-routes" });
      // routes were installed but the state word never moved on
      fs.writeFileSync(
        path.join(p.state, "selection", "selection.state"),
        "REQUESTED\n",
      );
      expect(p.run(["--recover"]).status).toBe(0);
      expect(selectedOf(p)).toBe("acme/other");
      expect(p.disagreements()).toEqual([]);
    });

    it("the apex file is made to follow the record even with no intent at all (a provision that died between its two writes)", async () => {
      const p = await pod("acme/other");
      fs.writeFileSync(path.join(p.dyn, "dev-alice.yml"), HELLO_ROUTES);
      expect(p.disagreements().length).toBeGreaterThan(0);
      const r = p.run(["--recover"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("reinstalled");
      expect(p.disagreements()).toEqual([]);
    });

    it("a state in flight with no intent (a hand-edited or half-removed one) is reverted, not left stuck", async () => {
      const p = await pod("acme/other");
      fs.mkdirSync(path.join(p.state, "selection"), { recursive: true });
      fs.writeFileSync(
        path.join(p.state, "selection", "selection.state"),
        "ROUTES_APPLIED\n",
      );
      fs.writeFileSync(path.join(p.dyn, "dev-alice.yml"), HELLO_ROUTES);
      expect(p.run(["--recover"]).status).toBe(0);
      expect(p.disagreements()).toEqual([]);
      expect(p.machine()).toBe("FAILED");
    });
  },
);

maybe("selection: a step that fails is undone, not half applied", () => {
  it("a front door that cannot be moved puts the routes back and fails the switch (exit 1, FAILED, no intent)", async () => {
    const p = await pod("acme/other");
    fs.writeFileSync(path.join(p.dir, "front.fail"), "");
    const r = p.run(["hello"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(
      /failed: the front door could not be moved to :\d+; the apex and :22 stay on acme\/other/,
    );
    expect(selectedOf(p)).toBe("acme/other");
    expect(read(path.join(p.dyn, "dev-alice.yml"))).toBe(OTHER_ROUTES);
    expect(p.disagreements()).toEqual([]);
    expect(p.machine()).toBe("FAILED");
    expect(p.pending()).toEqual([]);
    // the machine is not stuck: the next switch works once the door does
    fs.rmSync(path.join(p.dir, "front.fail"));
    expect(p.run(["hello"]).status).toBe(0);
    expect(selectedOf(p)).toBe("acme/hello");
    expect(p.machine()).toBe("COMMITTED");
    expect(p.disagreements()).toEqual([]);
  });

  it("a record that cannot be rewritten puts routes AND the front door back", async () => {
    const p = await pod("acme/other");
    // the temp file's path is a directory: jq's redirect fails
    fs.mkdirSync(path.join(p.host, ".container.json.tmp"));
    const r = p.run(["hello"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(
      /failed: could not rewrite .*container\.json for acme\/hello/,
    );
    expect(selectedOf(p)).toBe("acme/other");
    expect(p.disagreements()).toEqual([]);
    // the front door went to hello, then back to other (the record's member)
    expect(p.frontCalls()).toEqual([String(p.helloPort), String(p.otherPort)]);
    expect(p.machine()).toBe("FAILED");
    expect(p.pending()).toEqual([]);
  });

  it("a refusal (unknown, stopped, no routes) opens no intent and moves no state", async () => {
    const p = await pod("acme/other");
    expect(p.run(["nope"]).status).toBe(2);
    fs.rmSync(path.join(p.host, "routes", "hello.yml"));
    expect(p.run(["hello"]).status).toBe(2);
    expect(p.pending()).toEqual([]);
    expect(p.machine()).toBe("IDLE");
    expect(p.frontCalls()).toEqual([]);
    expect(read(path.join(p.dyn, "dev-alice.yml"))).toBe(OTHER_ROUTES);
  });

  it("the happy path walks REQUESTED..COMMITTED and ends with the three artifacts on the new member", async () => {
    const p = await pod("acme/other");
    const r = p.run(["hello"]);
    expect({ code: r.status, err: r.stderr }).toEqual({ code: 0, err: "" });
    expect(r.stdout).toContain("selected acme/hello (hello, ssh :");
    expect(selectedOf(p)).toBe("acme/hello");
    expect(p.machine()).toBe("COMMITTED");
    expect(p.pending()).toEqual([]);
    expect(p.disagreements()).toEqual([]);
    expect(p.frontCalls()).toEqual([String(p.helloPort)]);
  });
});

// ── the machine, as a table ─────────────────────────────────────────────────
const STATES = [
  "IDLE",
  "REQUESTED",
  "ROUTES_APPLIED",
  "FRONT_DOOR_APPLIED",
  "COMMITTED",
  "FAILED",
];
const EVENTS = [
  "request",
  "routes_done",
  "front_done",
  "commit_done",
  "fail",
  "recover_forward",
  "recover_back",
];
const R = "refused";
const TABLE: Record<string, Record<string, string>> = {
  IDLE: {
    request: "REQUESTED",
    routes_done: R,
    front_done: R,
    commit_done: R,
    fail: R,
    recover_forward: R,
    recover_back: R,
  },
  REQUESTED: {
    request: R,
    routes_done: "ROUTES_APPLIED",
    front_done: R,
    commit_done: R,
    fail: "FAILED",
    recover_forward: R,
    recover_back: "FAILED",
  },
  ROUTES_APPLIED: {
    request: R,
    routes_done: R,
    front_done: "FRONT_DOOR_APPLIED",
    commit_done: R,
    fail: "FAILED",
    recover_forward: R,
    recover_back: "FAILED",
  },
  FRONT_DOOR_APPLIED: {
    request: R,
    routes_done: R,
    front_done: R,
    commit_done: "COMMITTED",
    fail: "FAILED",
    recover_forward: "COMMITTED",
    recover_back: "FAILED",
  },
  COMMITTED: {
    request: "REQUESTED",
    routes_done: R,
    front_done: R,
    commit_done: R,
    fail: R,
    recover_forward: "COMMITTED",
    recover_back: R,
  },
  FAILED: {
    request: "REQUESTED",
    routes_done: R,
    front_done: R,
    commit_done: R,
    fail: R,
    recover_forward: R,
    recover_back: R,
  },
};

maybe("selection machine: every (state, event) pair is decided", () => {
  for (const s of STATES) {
    for (const e of EVENTS) {
      it(`${s} + ${e} -> ${TABLE[s]![e]}`, () => {
        const r = spawnSync(
          "bash",
          ["-c", `. '${SELECT}'\nselection_transition ${s} ${e}`],
          {
            env: {
              PATH: PATH_,
              FACTORY_ENTRYPOINT_SOURCED: "1",
              FACTORY_STATE_LIB: STATE_LIB,
            },
            encoding: "utf8",
          },
        );
        if (TABLE[s]![e] === R) {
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

  it("the script's own header lists exactly these states and events", () => {
    const head = read(SELECT).split("\nset -uo pipefail")[0]!;
    for (const s of STATES) expect(head).toContain(s);
    for (const e of EVENTS) expect(head).toContain(e);
  });

  it("every state has a way out (liveness): a request or a recovery", () => {
    for (const s of STATES) {
      const exits = EVENTS.filter(
        (e) => TABLE[s]![e] !== R && TABLE[s]![e] !== s,
      );
      expect({ s, exits: exits.length > 0 }).toEqual({ s, exits: true });
    }
  });
});

// ── the queue ───────────────────────────────────────────────────────────────
maybe(
  "selection requests are a queue: in order, each requester answered",
  () => {
    let dir: string;
    let state: string;
    let requests: string;
    let bin: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "pod-queue-"));
      state = path.join(dir, "state");
      requests = path.join(dir, "requests");
      bin = path.join(dir, "bin");
      for (const d of [state, requests, bin]) fs.mkdirSync(d);
      // The applier, stubbed: it takes a moment (so requests pile up), records
      // the order and answers by name.
      fs.writeFileSync(
        path.join(bin, "factory-pod-select"),
        `#!/bin/sh\necho "$1" >> '${dir}/order.log'\nsleep 0.3\ncase "$1" in a|b|c) echo "selected $1"; exit 0 ;; *) echo "refused: $1" >&2; exit 2 ;; esac\n`,
        { mode: 0o755 },
      );
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const env = () => ({
      PATH: `${bin}:${PATH_}`,
      FACTORY_ENTRYPOINT_SOURCED: "1",
      FACTORY_POD_STATE_DIR: state,
      FACTORY_POD_REQUESTS_DIR: requests,
      FACTORY_POD_FILE: POD_FIXTURE,
      FACTORY_SELECT_WAIT: "20",
    });

    it("three members asking at once are applied oldest first and each gets its OWN answer and exit code", () => {
      const client = `env -u FACTORY_ENTRYPOINT_SOURCED '${SELECT_CLIENT}'`;
      const r = spawnSync(
        "bash",
        [
          "-c",
          `. '${ENTRYPOINT}'
pod_select_loop &
loop=$!
for i in $(seq 1 20); do [ -f '${state}/select.protocol' ] && break; sleep 0.1; done
set +e
( ${client} a > '${dir}/a.out' 2>&1; echo $? > '${dir}/a.rc' ) &
sleep 0.15
( ${client} nope > '${dir}/n.out' 2>&1; echo $? > '${dir}/n.rc' ) &
sleep 0.15
( ${client} c > '${dir}/c.out' 2>&1; echo $? > '${dir}/c.rc' ) &
wait $(jobs -p | grep -v "^$loop$")
kill $loop`,
        ],
        { env: env(), encoding: "utf8" },
      );
      expect(r.status).toBe(0);
      expect(read(path.join(state, "select.protocol"))).toBe("2\n");
      expect(read(path.join(dir, "order.log")).trim().split("\n")).toEqual([
        "a",
        "nope",
        "c",
      ]);
      expect(read(path.join(dir, "a.out"))).toContain("selected a");
      expect(read(path.join(dir, "a.rc")).trim()).toBe("0");
      expect(read(path.join(dir, "n.out"))).toContain("refused: nope");
      expect(read(path.join(dir, "n.rc")).trim()).toBe("2");
      expect(read(path.join(dir, "c.out"))).toContain("selected c");
      expect(read(path.join(dir, "c.rc")).trim()).toBe("0");
      // three answers, one per request id, and every request consumed
      const answers = fs.readdirSync(path.join(state, "select.results"));
      expect(answers.filter((n) => n.endsWith(".json"))).toHaveLength(3);
      expect(fs.readdirSync(requests)).toEqual([]);
    });

    it("an older member's single slot is still served, and answered in the single result file", () => {
      fs.writeFileSync(
        path.join(requests, "select.request"),
        JSON.stringify({
          name: "b",
          id: "old-1",
          requestedAt: new Date().toISOString(),
        }),
      );
      const r = spawnSync(
        "bash",
        [
          "-c",
          `. '${ENTRYPOINT}'
pod_select_loop &
loop=$!
for i in $(seq 1 40); do [ -f '${state}/select.result' ] && break; sleep 0.25; done
kill $loop`,
        ],
        { env: env(), encoding: "utf8" },
      );
      expect(r.status).toBe(0);
      expect(JSON.parse(read(path.join(state, "select.result")))).toMatchObject(
        {
          id: "old-1",
          name: "b",
          ok: true,
        },
      );
      expect(fs.existsSync(path.join(requests, "select.request"))).toBe(false);
    });

    it("a request that is a symlink is never read or removed (queue names included)", () => {
      const target = path.join(dir, "elsewhere");
      fs.writeFileSync(target, JSON.stringify({ name: "a", id: "x" }));
      fs.symlinkSync(
        target,
        path.join(requests, "select.1700000000000000000-9.request"),
      );
      const r = spawnSync(
        "bash",
        [
          "-c",
          `. '${ENTRYPOINT}'\npod_select_loop &\nloop=$!\nsleep 2.5\nkill $loop`,
        ],
        { env: env(), encoding: "utf8" },
      );
      expect(r.status).toBe(0);
      expect(fs.existsSync(path.join(dir, "order.log"))).toBe(false);
      expect(
        fs
          .lstatSync(
            path.join(requests, "select.1700000000000000000-9.request"),
          )
          .isSymbolicLink(),
      ).toBe(true);
    });

    it("with an older `net` (no select.protocol) factory-select keeps to the single slot", () => {
      const r = spawnSync("bash", [SELECT_CLIENT, "a"], {
        env: {
          ...env(),
          FACTORY_ENTRYPOINT_SOURCED: "",
          FACTORY_SELECT_WAIT: "1",
          PATH: PATH_,
        },
        encoding: "utf8",
      });
      expect(r.status).toBe(4);
      // nothing answered, the slot request was written where an older net looks (and is left, as before)
      expect(fs.existsSync(path.join(requests, "select.request"))).toBe(true);
    });

    it("with the queue protocol a requester that gave up takes its own request back", () => {
      fs.writeFileSync(path.join(state, "select.protocol"), "2\n");
      const r = spawnSync("bash", [SELECT_CLIENT, "a"], {
        env: {
          ...env(),
          FACTORY_ENTRYPOINT_SOURCED: "",
          FACTORY_SELECT_WAIT: "1",
          PATH: PATH_,
        },
        encoding: "utf8",
      });
      expect(r.status).toBe(4);
      expect(fs.readdirSync(requests)).toEqual([]);
    });
  },
);

// ── main_net's recovery ─────────────────────────────────────────────────────
maybe("recover_selection (main_net, before the front door)", () => {
  it("runs the applier's recovery and re-reads the front door target from the record it may have rewritten", async () => {
    const p = await pod("acme/other");
    // a switch killed after the front door moved: recovery will FINISH it
    p.run(["hello"], { FACTORY_POD_SELECT_CRASH_AT: "after-front" });
    const wrapper = path.join(p.bin, "factory-pod-select");
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec bash '${SELECT}' "$@"\n`, {
      mode: 0o755,
    });
    const r = spawnSync(
      "bash",
      [
        "-c",
        `. '${ENTRYPOINT}'\nlog() { echo "log:$*"; }\nCFG_POD_FILE='${p.record}'\nCFG_FRONT_TARGET=${p.otherPort}\nrecover_selection\necho "target=$CFG_FRONT_TARGET"`,
      ],
      {
        env: {
          PATH: `${p.bin}:${PATH_}`,
          FACTORY_ENTRYPOINT_SOURCED: "1",
          FACTORY_POD_HOST_DIR: p.host,
          FACTORY_POD_DYNAMIC_DIR: p.dyn,
          FACTORY_POD_STATE_DIR: p.state,
          FACTORY_STATE_LIB: STATE_LIB,
        },
        encoding: "utf8",
      },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`target=${p.helloPort}`);
    expect(r.stdout).toContain("finished the switch to acme/hello");
    expect(p.disagreements()).toEqual([]);
  });

  it("a failing recovery only warns: the boot goes on with the record's own target", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pod-recover-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, "bin"));
    fs.writeFileSync(
      path.join(dir, "bin", "factory-pod-select"),
      "#!/bin/sh\necho trouble >&2\nexit 1\n",
      { mode: 0o755 },
    );
    const rec = path.join(dir, "pod.json");
    fs.copyFileSync(POD_FIXTURE, rec);
    const r = spawnSync(
      "bash",
      [
        "-c",
        `. '${ENTRYPOINT}'\nCFG_POD_FILE='${rec}'\nCFG_FRONT_TARGET=2201\nrecover_selection\necho "target=$CFG_FRONT_TARGET rc=$?"`,
      ],
      {
        env: {
          PATH: `${dir}/bin:${PATH_}`,
          FACTORY_ENTRYPOINT_SOURCED: "1",
        },
        encoding: "utf8",
      },
    );
    expect(r.stdout).toContain("target=2201 rc=0");
    expect(r.stderr).toContain("selection recovery ended with 1");
  });
});

// ── the front door ──────────────────────────────────────────────────────────
maybe(
  "factory-pod-front: the chain is replaced in ONE transaction; the marker never lies",
  () => {
    let dir: string;
    let bin: string;
    let log: string;
    let state: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "pod-front-"));
      bin = path.join(dir, "bin");
      state = path.join(dir, "state");
      log = path.join(dir, "calls.log");
      fs.mkdirSync(bin);
      for (const t of ["iptables", "ip6tables"]) {
        // `-C PREROUTING` says no until `-I PREROUTING` ran; `-C FACTORY_FRONT`
        // (the read-back) says yes unless `<tool>.no-stick` exists.
        fs.writeFileSync(
          path.join(bin, t),
          `#!/bin/sh\nprintf '%s %s\\n' "${t}" "$*" >> '${log}'\ncase " $* " in *" -C PREROUTING "*) [ -f '${dir}/${t}.hooked' ] && exit 0; exit 1 ;; *" -C "*) [ -f '${dir}/${t}.no-stick' ] && exit 1; exit 0 ;; *" -I PREROUTING "*) touch '${dir}/${t}.hooked' ;; esac\nexit 0\n`,
          { mode: 0o755 },
        );
        // The atomic restore: log the whole ruleset it was handed; `<tool>.restore-fails` refuses it.
        fs.writeFileSync(
          path.join(bin, `${t}-restore`),
          `#!/bin/sh\nprintf '%s-restore %s\\n' "${t}" "$*" >> '${log}'\ncat >> '${log}'\n[ ! -f '${dir}/${t}.restore-fails' ] || exit 1\n`,
          { mode: 0o755 },
        );
      }
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const run = (args: string[]) =>
      spawnSync("sh", [FRONT, ...args], {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          FACTORY_POD_STATE_DIR: state,
          FACTORY_STATE_LIB: STATE_LIB,
        },
        encoding: "utf8",
      });

    it("swaps the chain with one restore (`:CHAIN` + the rule + COMMIT) and never flushes it", () => {
      const a = run(["2201"]);
      expect({ code: a.status, err: a.stderr }).toEqual({ code: 0, err: "" });
      expect(read(path.join(state, "front-door.applied"))).toBe("2201\n");
      const first = read(log);
      expect(first).toContain(
        "iptables-restore --noflush\n*nat\n:FACTORY_FRONT - [0:0]\n-A FACTORY_FRONT -p tcp -j REDIRECT --to-ports 2201\nCOMMIT\n",
      );
      fs.writeFileSync(log, "");
      expect(run(["2202"]).status).toBe(0);
      const again = read(log);
      // a switch: ONE restore per family, no flush, no chain create, no second hook
      expect(again).toContain(
        "-A FACTORY_FRONT -p tcp -j REDIRECT --to-ports 2202",
      );
      expect(again).not.toMatch(/ -F /);
      expect(again).not.toMatch(/ -N /);
      expect(again).not.toMatch(
        / -A FACTORY_FRONT[^\n]*\n[^*:]*-A FACTORY_FRONT/,
      );
      expect(again.match(/tables-restore --noflush\n\*nat/g)).toHaveLength(2); // v4 + v6
      // …and the ssh guard, one filter transaction per family.
      expect(again.match(/tables-restore --noflush\n\*filter/g)).toHaveLength(
        2,
      );
      expect(again).not.toMatch(/ -I PREROUTING /);
      expect(read(path.join(state, "front-door.applied"))).toBe("2202\n");
    });

    it("a restore the kernel refuses changes nothing and REMOVES the marker (the healthcheck must not pass)", () => {
      expect(run(["2201"]).status).toBe(0);
      expect(fs.existsSync(path.join(state, "front-door.applied"))).toBe(true);
      fs.writeFileSync(path.join(dir, "iptables.restore-fails"), "");
      const bad = run(["2202"]);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toBe(
        "factory-pod-front: could not write the IPv4 front door (NET_ADMIN? nat table?)\n",
      );
      expect(fs.existsSync(path.join(state, "front-door.applied"))).toBe(false);
    });

    it("a rule that did not stick (read-back fails) also removes the marker", () => {
      expect(run(["2201"]).status).toBe(0);
      fs.writeFileSync(path.join(dir, "iptables.no-stick"), "");
      expect(run(["2202"]).status).toBe(1);
      expect(fs.existsSync(path.join(state, "front-door.applied"))).toBe(false);
      // and the next good apply brings it back
      fs.rmSync(path.join(dir, "iptables.no-stick"));
      expect(run(["2202"]).status).toBe(0);
      expect(read(path.join(state, "front-door.applied"))).toBe("2202\n");
    });

    it("an IPv6 failure FAILS the apply: both families or neither, and the marker is removed", () => {
      fs.writeFileSync(path.join(dir, "ip6tables.restore-fails"), "");
      const r = run(["2201"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("could not write the IPv6 front door");
      expect(fs.existsSync(path.join(state, "front-door.applied"))).toBe(false);
    });

    it("two applies at once serialise (one lock for the whole apply, marker = the last one's port)", () => {
      const r = spawnSync(
        "sh",
        [
          "-c",
          `'${FRONT}' 2201 >/dev/null & '${FRONT}' 2202 >/dev/null & wait`,
        ],
        {
          env: {
            PATH: `${bin}:/usr/bin:/bin`,
            FACTORY_POD_STATE_DIR: state,
            FACTORY_STATE_LIB: STATE_LIB,
          },
          encoding: "utf8",
        },
      );
      expect(r.status).toBe(0);
      const marker = read(path.join(state, "front-door.applied")).trim();
      expect(["2201", "2202"]).toContain(marker);
      // the last ruleset written is the one the marker names
      const rules = [...read(log).matchAll(/--to-ports (\d+)/g)].map(
        (m) => m[1],
      );
      expect(rules[rules.length - 1]).toBe(marker);
    });
  },
);
