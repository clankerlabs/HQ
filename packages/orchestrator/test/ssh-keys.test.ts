/**
 * The pod's ssh keys follow their source, run through the REAL
 * entrypoint functions and the REAL `factory-authorized-keys`, with `curl`
 * replaced by a stub that answers with keys, with nothing, or with an error:
 *
 *  - a key removed at the source stops being accepted (a key an earlier answer
 *    cached does not live on in a second file);
 *  - an EMPTY answer clears;
 *  - an ERROR keeps the last good answer, but only for 24 hours (the cache
 *    carries the time it was fetched), then it clears: fail closed;
 *  - sshd has ONE source: `AuthorizedKeysFile none`, the command decides;
 *  - the machine (`ssh_keys_transition`) is a table: every (state, event) pair
 *    is decided here, so a new state or event cannot ship undecided.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const ENTRYPOINT = path.join(ROOT, "images", "entrypoint.sh");
const COMMAND = path.join(ROOT, "images", "bin", "factory-authorized-keys");
const STATE_LIB = path.join(ROOT, "images", "lib", "state.sh");
const DOCKERFILE = path.join(ROOT, "images", "base", "Dockerfile");

const haveTools = ["bash", "curl", "flock"].every(
  (t) => spawnSync("sh", ["-c", `command -v ${t}`]).status === 0,
);
const maybe = haveTools ? describe : describe.skip;

const K1 = "ssh-ed25519 AAAAK1 one";
const K2 = "ssh-ed25519 AAAAK2 two";
const HOUR = 3600;

let dir: string;
let state: string; // FACTORY_STATE_DIR
let home: string;
let bin: string; // a PATH dir with the curl stub
let answerFile: string; // what the curl stub says

beforeEach(() => {
  dir = tempDir("ssh-keys-");
  state = path.join(dir, "etc-factory");
  home = path.join(dir, "home");
  bin = path.join(dir, "bin");
  answerFile = path.join(dir, "answer");
  fs.mkdirSync(path.join(state, "ssh"), { recursive: true });
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  // The source's answer: `keys <file>` (200 + body), `empty` (200, no body)
  // or `error` (a non-2xx / a timeout: curl -f fails).
  fs.writeFileSync(
    path.join(bin, "curl"),
    `#!/bin/sh\nread -r mode rest < "${answerFile}"\ncase "$mode" in\n  keys) cat "$rest" ;;\n  empty) exit 0 ;;\n  *) exit 22 ;;\nesac\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(state, "ssh", "keysource"), "github-keys\n");
  fs.writeFileSync(path.join(state, "ssh", "login"), "octocat\n");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function answer(kind: "keys" | "empty" | "error", keys: string[] = []): void {
  const body = path.join(dir, "answer-body");
  fs.writeFileSync(body, keys.map((k) => `${k}\n`).join(""));
  fs.writeFileSync(
    answerFile,
    kind === "keys" ? `keys ${body}\n` : `${kind}\n`,
  );
}

const env = () => ({
  PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  HOME: home,
  FACTORY_STATE_DIR: state,
  FACTORY_ENTRYPOINT_SOURCED: "1",
  FACTORY_STATE_LIB: STATE_LIB,
  FACTORY_AUTHORIZED_KEYS_BIN: COMMAND,
});

/** One boot/sync/loop pass of the entrypoint's prefetch. */
function prefetch(): { code: number; out: string; err: string } {
  const r = spawnSync(
    "bash",
    [
      "-c",
      `. '${ENTRYPOINT}'\nCFG_REPO_USER=developer CFG_USER=octocat CFG_HOME='${home}' CFG_SSH_KEYSOURCE=github-keys\nprefetch_authorized_keys`,
    ],
    { env: env(), encoding: "utf8" },
  );
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** What sshd's AuthorizedKeysCommand answers right now (as `nobody`, no env). */
function command(): string[] {
  const r = spawnSync("sh", [COMMAND, "developer"], {
    env: {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      FACTORY_STATE_DIR: state,
    },
    encoding: "utf8",
  });
  return r.stdout.split("\n").filter(Boolean);
}

const sshdOneSource = () =>
  /echo "AuthorizedKeysFile none" >> \/etc\/ssh\/sshd_config/.test(
    fs.readFileSync(DOCKERFILE, "utf8"),
  );

/**
 * Every key sshd would ACCEPT: the command's answer, plus the file named by
 * AuthorizedKeysFile when the image does not turn that source off.
 */
function accepted(): string[] {
  const keys = new Set(command());
  const f = path.join(home, ".ssh", "authorized_keys");
  if (!sshdOneSource() && fs.existsSync(f)) {
    for (const k of fs.readFileSync(f, "utf8").split("\n"))
      if (k.trim()) keys.add(k);
  }
  return [...keys].sort();
}

const rd = (n: string) => {
  try {
    return fs.readFileSync(path.join(state, "ssh", n), "utf8").trim();
  } catch {
    return "";
  }
};
const backdate = (seconds: number) =>
  fs.writeFileSync(
    path.join(state, "ssh", "keys.fetched"),
    `${Math.floor(Date.now() / 1000) - seconds}\n`,
  );

maybe("ssh keys follow their source", () => {
  it("a good answer is applied and remembered as FRESH", () => {
    answer("keys", [K1, K2]);
    assert.equal(prefetch().code, 0);
    assert.deepEqual(accepted(), [K1, K2]);
    assert.equal(rd("keys.state"), "FRESH");
  });

  it("a key removed at the source leaves, even when the source is read only by the next prefetch", () => {
    answer("keys", [K1, K2]);
    prefetch();
    answer("keys", [K1]);
    // Between the prefetches the live answer already decides.
    assert.deepEqual(accepted(), [K1]);
    prefetch();
    assert.deepEqual(accepted(), [K1]);
  });

  it("an EMPTY answer clears every key (no file keeps the old ones)", () => {
    answer("keys", [K1, K2]);
    prefetch();
    answer("empty");
    assert.equal(prefetch().code, 0);
    assert.deepEqual(accepted(), []);
    assert.equal(rd("keys.state"), "EMPTY_SOURCE");
    assert.equal(rd("keys.cache"), "");
  });

  it("an ERROR keeps the last good answer for 24 hours", () => {
    answer("keys", [K1, K2]);
    prefetch();
    answer("error");
    backdate(23 * HOUR);
    assert.equal(prefetch().code, 0);
    assert.deepEqual(accepted(), [K1, K2]);
    assert.equal(rd("keys.state"), "STALE");
  });

  it("an ERROR past 24 hours clears (fail closed), in the command and in the prefetch", () => {
    answer("keys", [K1, K2]);
    prefetch();
    answer("error");
    backdate(25 * HOUR);
    // The handshake path never waits for a prefetch to notice the age.
    assert.deepEqual(accepted(), []);
    assert.equal(prefetch().code, 0);
    assert.deepEqual(accepted(), []);
    assert.equal(rd("keys.state"), "UNSET");
    assert.equal(rd("keys.cache"), "");
  });

  it("the source coming back after an outage revives the keys", () => {
    answer("keys", [K1]);
    prefetch();
    answer("error");
    backdate(25 * HOUR);
    prefetch();
    answer("keys", [K2]);
    prefetch();
    assert.deepEqual(accepted(), [K2]);
    assert.equal(rd("keys.state"), "FRESH");
  });

  it("an error with nothing ever fetched leaves nothing (and says so)", () => {
    answer("error");
    const r = prefetch();
    assert.equal(r.code, 0);
    assert.deepEqual(accepted(), []);
    assert.equal(rd("keys.state"), "UNSET");
    assert.match(r.err, /no public SSH keys|could not/i);
  });

  it("an error after an EMPTY answer stays empty", () => {
    answer("empty");
    prefetch();
    answer("error");
    prefetch();
    assert.deepEqual(accepted(), []);
    assert.equal(rd("keys.state"), "EMPTY_SOURCE");
  });

  it("a crash between the cache and the state never widens: a state that is not FRESH or STALE serves nothing", () => {
    fs.writeFileSync(path.join(state, "ssh", "keys.cache"), `${K1}\n`);
    backdate(0);
    answer("error");
    for (const s of ["UNSET", "EMPTY_SOURCE", ""]) {
      if (s) fs.writeFileSync(path.join(state, "ssh", "keys.state"), `${s}\n`);
      else fs.rmSync(path.join(state, "ssh", "keys.state"), { force: true });
      assert.deepEqual({ s, keys: command() }, { s, keys: [] });
    }
  });

  it("sshd has ONE source: the home file is turned off in the image", () => {
    assert.equal(sshdOneSource(), true);
  });

  it("the `list` source is static and never goes stale", () => {
    fs.writeFileSync(path.join(state, "ssh", "keysource"), "list\n");
    fs.writeFileSync(path.join(state, "ssh", "keys"), `${K1}\n`);
    answer("error"); // never asked
    assert.deepEqual(command(), [K1]);
  });

  it("--live distinguishes an empty answer (0) from an error (3)", () => {
    const run = () =>
      spawnSync("sh", [COMMAND, "--live"], {
        env: {
          PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          FACTORY_STATE_DIR: state,
        },
        encoding: "utf8",
      });
    answer("keys", [K1]);
    assert.deepEqual(
      { s: run().status, o: run().stdout },
      {
        s: 0,
        o: `${K1}\n`,
      },
    );
    answer("empty");
    assert.deepEqual({ s: run().status, o: run().stdout }, { s: 0, o: "" });
    answer("error");
    assert.equal(run().status, 3);
  });
});

// ── the machine, as a table ─────────────────────────────────────────────────
type S = "UNSET" | "FRESH" | "STALE" | "EMPTY_SOURCE";
const STATES: S[] = ["UNSET", "FRESH", "STALE", "EMPTY_SOURCE"];
const EVENTS = ["answer_keys", "answer_empty", "answer_error", "expire"];
const REFUSED = "refused";
const TABLE: Record<S, Record<string, S | typeof REFUSED>> = {
  UNSET: {
    answer_keys: "FRESH",
    answer_empty: "EMPTY_SOURCE",
    answer_error: "UNSET",
    expire: REFUSED,
  },
  FRESH: {
    answer_keys: "FRESH",
    answer_empty: "EMPTY_SOURCE",
    answer_error: "STALE",
    expire: "UNSET",
  },
  STALE: {
    answer_keys: "FRESH",
    answer_empty: "EMPTY_SOURCE",
    answer_error: "STALE",
    expire: "UNSET",
  },
  EMPTY_SOURCE: {
    answer_keys: "FRESH",
    answer_empty: "EMPTY_SOURCE",
    answer_error: "EMPTY_SOURCE",
    expire: REFUSED,
  },
};

maybe("ssh_keys machine: every (state, event) pair is decided", () => {
  for (const s of STATES) {
    for (const e of EVENTS) {
      it(`${s} + ${e} -> ${TABLE[s][e]}`, () => {
        const r = spawnSync(
          "bash",
          ["-c", `. '${ENTRYPOINT}'\nssh_keys_transition ${s} ${e}`],
          { env: env(), encoding: "utf8" },
        );
        if (TABLE[s][e] === REFUSED) {
          assert.equal(r.status, 1);
          assert.equal(r.stdout, "");
        } else {
          assert.deepEqual(
            { status: r.status, out: r.stdout.trim() },
            {
              status: 0,
              out: TABLE[s][e],
            },
          );
        }
      });
    }
  }

  it("the entrypoint's own table lists exactly these states and events", () => {
    const src = fs.readFileSync(ENTRYPOINT, "utf8");
    const header = src.slice(src.indexOf("ssh_keys machine"));
    for (const s of STATES) assert.ok(header.includes(s), header);
    for (const e of EVENTS) assert.ok(header.includes(e), header);
  });

  it("every non-terminal state has a way out (liveness)", () => {
    for (const s of STATES) {
      const exits = EVENTS.filter(
        (e) => TABLE[s][e] !== REFUSED && TABLE[s][e] !== s,
      );
      assert.deepEqual({ s, exits: exits.length > 0 }, { s, exits: true });
    }
  });
});
