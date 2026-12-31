/**
 * `images/lib/state.sh`, the shell convention for state kept in files, run
 * through REAL shells (dash, bash, whatever `sh` is) in a temp directory:
 *
 *  - `state_move` is a compare-and-set: every (holds, FROM) pair is decided
 *    in a table, an illegal move is REFUSED (exit 1, a message on stderr, the
 *    file untouched), never a silent no-op;
 *  - the write is one rename: no temp file is left, a stale temp file from a
 *    crashed writer changes nothing;
 *  - intents are two-phase: a process killed between begin and commit leaves
 *    the intent open, `state_intent_pending` lists it (oldest first), and a
 *    recovery step closes it;
 *  - concurrent `state_move` calls for the same FROM -> TO serialize: exactly
 *    one wins.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";

const LIB = path.resolve(import.meta.dirname, "../../../images/lib/state.sh");

function have(cmd: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
}

// dash is the shell the image's `sh` is; bash covers the other common one.
const SHELLS = ["sh", "dash", "bash"].filter(have);

let dir: string;
beforeEach(() => {
  dir = tempDir("state-lib-");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

type Out = { code: number; out: string; err: string };

/** Source the library and run `script` in a fresh `shell`, under `set -eu`
 * when `strict` (the way a pod script runs it). */
function sh(shell: string, script: string, strict = true): Out {
  const r = spawnSync(
    shell,
    ["-c", `${strict ? "set -eu\n" : ""}. "${LIB}"\n${script}`],
    { encoding: "utf8", cwd: dir },
  );
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

function spawnSh(shell: string, script: string): Promise<Out> {
  return new Promise((resolve) => {
    const p = spawn(shell, ["-c", `. "${LIB}"\n${script}`], { cwd: dir });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code, signal) =>
      resolve({ code: code ?? (signal ? 128 : -1), out, err }),
    );
  });
}

describe("state.sh is plain POSIX sh", () => {
  it("passes `sh -n`, and `dash -n` and `bash -n` where present", () => {
    for (const s of SHELLS) {
      const r = spawnSync(s, ["-n", LIB], { encoding: "utf8" });
      assert.deepEqual(
        { shell: s, status: r.status, err: r.stderr },
        {
          shell: s,
          status: 0,
          err: "",
        },
      );
    }
  });

  it("uses no bashism and no shell option of its own", () => {
    const src = fs.readFileSync(LIB, "utf8");
    const code = src
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .join("\n");
    assert.doesNotMatch(
      code,
      /\[\[|\blocal\b|\bdeclare\b|\bsource\b|<\(|\bset -/,
    );
    assert.doesNotMatch(
      code,
      /\$\{[^}]*[,^]{1,2}[^}]*\}|\bshopt\b|\bmapfile\b/,
    );
  });
});

for (const shell of SHELLS)
  describe(`state.sh under ${shell}`, () => {
    describe("state_read", () => {
      it("prints the word, and nothing for an absent or empty file", () => {
        assert.deepEqual(sh(shell, `state_read ./missing`), {
          code: 0,
          out: "",
          err: "",
        });
        fs.writeFileSync(path.join(dir, "empty"), "");
        assert.equal(sh(shell, `state_read ./empty`).out, "");
        fs.writeFileSync(path.join(dir, "f"), "ready\nnoise\n");
        assert.deepEqual(sh(shell, `state_read ./f`), {
          code: 0,
          out: "ready\n",
          err: "",
        });
      });

      it("is usage-checked", () => {
        assert.equal(sh(shell, `state_read`, false).code, 2);
      });
    });

    describe("state_move: every (holds, FROM) pair is decided", () => {
      const holds: (string | null)[] = [null, "a", "b"];
      const froms = ["-", "a", "b", "c"];
      for (const h of holds) {
        for (const from of froms) {
          const legal = h === null ? from === "-" : from === h;
          it(`file ${h === null ? "absent" : `holds ${h}`}, ${from} -> z: ${legal ? "moves" : "refused"}`, () => {
            const f = path.join(dir, "s");
            if (h !== null) fs.writeFileSync(f, `${h}\n`);
            const r = sh(shell, `state_move ./s ${from} z`, false);
            if (legal) {
              assert.equal(r.code, 0);
              assert.equal(fs.readFileSync(f, "utf8"), "z\n");
            } else {
              assert.equal(r.code, 1);
              assert.match(r.err, /refused/);
              // the file is exactly as it was
              assert.equal(
                fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null,
                h === null ? null : `${h}\n`,
              );
            }
            // no temp file is left either way
            assert.deepEqual(
              fs.readdirSync(dir).filter((n) => n.includes(".tmp")),
              [],
            );
          });
        }
      }

      it("a refusal under `set -e` ends the script, the caller sees 1", () => {
        fs.writeFileSync(path.join(dir, "s"), "a\n");
        const r = sh(shell, `state_move ./s b c\necho unreachable`);
        assert.equal(r.code, 1);
        assert.equal(r.out, "");
      });

      it("walks a whole machine and refuses the way back", () => {
        const steps = [
          ["-", "new"],
          ["new", "running"],
          ["running", "done"],
        ];
        for (const [from, to] of steps) {
          assert.equal(sh(shell, `state_move ./m ${from} ${to}`).code, 0);
        }
        assert.equal(sh(shell, `state_read ./m`).out, "done\n");
        for (const [from, to] of steps) {
          // every step again is illegal now: the file holds `done`
          assert.equal(
            sh(shell, `state_move ./m ${from} ${to}`, false).code,
            1,
          );
        }
        assert.equal(sh(shell, `state_read ./m`).out, "done\n");
      });

      it("refuses bad words and a missing directory as misuse (2)", () => {
        for (const script of [
          `state_move ./s a`,
          `state_move ./s a b c`,
          `state_move ./s a 'two words'`,
          `state_move ./s a ''`,
          `state_move ./s a -`,
          `state_move ./s 'a b' c`,
          `state_move ./nodir/s - c`,
          `state_move '' - c`,
        ]) {
          const r = sh(shell, script, false);
          assert.deepEqual({ script, code: r.code }, { script, code: 2 });
          assert.match(r.err, /^state: /);
        }
        assert.deepEqual(fs.readdirSync(dir), []);
      });

      it("a temp file left by a crashed writer changes nothing", () => {
        fs.writeFileSync(path.join(dir, "s"), "a\n");
        fs.writeFileSync(path.join(dir, "s.tmp.99999"), "half");
        assert.equal(sh(shell, `state_move ./s a b`).code, 0);
        assert.equal(sh(shell, `state_read ./s`).out, "b\n");
      });

      it("a killed writer never leaves a torn state file", () => {
        fs.writeFileSync(path.join(dir, "s"), "a\n");
        // The process dies right after it starts moving; whatever it managed to
        // do, the file is a complete word.
        spawnSync(
          shell,
          ["-c", `. "${LIB}"\n(state_move ./s a b) & kill -9 $!`],
          {
            cwd: dir,
          },
        );
        const word = fs.readFileSync(path.join(dir, "s"), "utf8");
        assert.ok(["a\n", "b\n"].includes(word));
      });
    });

    describe("intents: a two-phase record recovered on boot", () => {
      const idir = () => {
        const d = path.join(dir, "intents");
        fs.mkdirSync(d, { recursive: true });
        return d;
      };

      it("begin, commit and abort close in order; nothing is pending after", () => {
        idir();
        assert.equal(
          sh(shell, `state_intent_begin ./intents a 'revoke k1'`).code,
          0,
        );
        assert.equal(sh(shell, `state_intent_begin ./intents b`).code, 0);
        assert.equal(sh(shell, `state_intent_pending ./intents`).out, "a\nb\n");
        assert.equal(
          sh(shell, `state_intent_payload ./intents a`).out,
          "revoke k1\n",
        );
        assert.equal(sh(shell, `state_intent_commit ./intents a`).code, 0);
        assert.equal(sh(shell, `state_intent_pending ./intents`).out, "b\n");
        assert.equal(sh(shell, `state_intent_abort ./intents b`).code, 0);
        assert.deepEqual(sh(shell, `state_intent_pending ./intents`), {
          code: 0,
          out: "",
          err: "",
        });
      });

      it("refuses every illegal intent move", () => {
        idir();
        // commit / abort / payload of an intent that is not open
        for (const script of [
          `state_intent_commit ./intents x`,
          `state_intent_abort ./intents x`,
          `state_intent_payload ./intents x`,
        ]) {
          const r = sh(shell, script, false);
          assert.deepEqual({ script, code: r.code }, { script, code: 1 });
          assert.match(r.err, /refused/);
        }
        // begin of one that is already open, payload untouched
        assert.equal(sh(shell, `state_intent_begin ./intents x one`).code, 0);
        const again = sh(shell, `state_intent_begin ./intents x two`, false);
        assert.equal(again.code, 1);
        assert.match(again.err, /already open/);
        assert.equal(
          sh(shell, `state_intent_payload ./intents x`).out,
          "one\n",
        );
        // closing twice: the second is refused
        assert.equal(sh(shell, `state_intent_commit ./intents x`).code, 0);
        assert.equal(
          sh(shell, `state_intent_commit ./intents x`, false).code,
          1,
        );
        assert.equal(
          sh(shell, `state_intent_abort ./intents x`, false).code,
          1,
        );
        // the same name can be begun again once closed
        assert.equal(sh(shell, `state_intent_begin ./intents x three`).code, 0);
      });

      it("refuses bad names, a missing directory and a multi-line payload (2)", () => {
        idir();
        for (const script of [
          `state_intent_begin ./intents '../x'`,
          `state_intent_begin ./intents '.hidden'`,
          `state_intent_begin ./intents 'a b'`,
          `state_intent_begin ./intents ''`,
          `state_intent_begin ./nodir a`,
          `state_intent_begin ./intents a "$(printf 'one\\ntwo')"`,
          `state_intent_begin ./intents`,
          `state_intent_commit ./intents`,
          `state_intent_pending`,
          `state_intent_pending ./nodir`,
        ]) {
          const r = sh(shell, script, false);
          assert.deepEqual({ script, code: r.code }, { script, code: 2 });
        }
        assert.equal(sh(shell, `state_intent_pending ./intents`).out, "");
      });

      it("a crash between begin and commit is found by pending and recovered", () => {
        idir();
        // The effect process: begins, starts the effect, is killed with -9
        // before it can commit.
        const r = spawnSync(
          shell,
          [
            "-c",
            `. "${LIB}"
state_intent_begin ./intents flip-fw 'close 8080'
state_intent_begin ./intents rotate-key 'k2'
state_intent_commit ./intents rotate-key
state_intent_begin ./intents post-msg 'hello'
kill -9 $$`,
          ],
          { cwd: dir, encoding: "utf8" },
        );
        assert.equal(r.signal, "SIGKILL");
        // Boot recovery: what is open, oldest first, with what it was doing.
        const pending = sh(shell, `state_intent_pending ./intents`)
          .out.split("\n")
          .filter(Boolean);
        assert.deepEqual(pending, ["flip-fw", "post-msg"]);
        assert.equal(
          sh(shell, `state_intent_payload ./intents flip-fw`).out,
          "close 8080\n",
        );
        // Recovery finishes one and reverts the other.
        assert.equal(
          sh(shell, `state_intent_commit ./intents flip-fw`).code,
          0,
        );
        assert.equal(
          sh(shell, `state_intent_abort ./intents post-msg`).code,
          0,
        );
        assert.equal(sh(shell, `state_intent_pending ./intents`).out, "");
        // Running recovery again is a refusal, not a second effect.
        assert.equal(
          sh(shell, `state_intent_commit ./intents flip-fw`, false).code,
          1,
        );
      });

      it("lists oldest first by the order of begin, not by name or clock", () => {
        idir();
        for (const n of ["zeta", "alpha", "mid"]) {
          assert.equal(sh(shell, `state_intent_begin ./intents ${n}`).code, 0);
        }
        assert.equal(
          sh(shell, `state_intent_pending ./intents`).out,
          "zeta\nalpha\nmid\n",
        );
        // closing the oldest and beginning it again puts it last
        assert.equal(sh(shell, `state_intent_commit ./intents zeta`).code, 0);
        assert.equal(sh(shell, `state_intent_begin ./intents zeta`).code, 0);
        assert.equal(
          sh(shell, `state_intent_pending ./intents`).out,
          "alpha\nmid\nzeta\n",
        );
      });

      it("a half-written intent (a leftover temp file) is never pending", () => {
        const d = idir();
        fs.writeFileSync(path.join(d, ".x.intent.tmp.123"), "7\nhalf");
        assert.equal(sh(shell, `state_intent_pending ./intents`).out, "");
        assert.equal(sh(shell, `state_intent_begin ./intents x`).code, 0);
        assert.equal(sh(shell, `state_intent_pending ./intents`).out, "x\n");
      });
    });

    describe("concurrent state_move calls serialize", () => {
      it("of N processes racing for the same FROM -> TO, exactly one wins", async () => {
        for (let round = 0; round < 5; round++) {
          const f = `race${round}`;
          const results = await Promise.all(
            Array.from({ length: 12 }, () =>
              spawnSh(shell, `state_move ./${f} - claimed`),
            ),
          );
          const codes = results.map((r) => r.code).sort();
          assert.deepEqual(codes, [0, ...Array(11).fill(1)]);
          for (const r of results.filter((x) => x.code === 1)) {
            assert.match(r.err, /refused/);
          }
          assert.equal(fs.readFileSync(path.join(dir, f), "utf8"), "claimed\n");
        }
      });

      it("of two contenders for one FROM with different TOs, one wins and its word stays", async () => {
        fs.writeFileSync(path.join(dir, "s"), "idle\n");
        const results = await Promise.all([
          ...Array.from({ length: 6 }, () =>
            spawnSh(shell, `state_move ./s idle left`),
          ),
          ...Array.from({ length: 6 }, () =>
            spawnSh(shell, `state_move ./s idle right`),
          ),
        ]);
        assert.equal(results.filter((r) => r.code === 0).length, 1);
        assert.equal(results.filter((r) => r.code === 1).length, 11);
        const final = fs.readFileSync(path.join(dir, "s"), "utf8").trim();
        assert.ok(["left", "right"].includes(final));
      });

      it("concurrent intent begins for one name: one wins; for different names all do, each once", async () => {
        fs.mkdirSync(path.join(dir, "i"));
        const same = await Promise.all(
          Array.from({ length: 8 }, () =>
            spawnSh(shell, `state_intent_begin ./i one`),
          ),
        );
        assert.equal(same.filter((r) => r.code === 0).length, 1);
        const names = Array.from({ length: 8 }, (_, i) => `n${i}`);
        const many = await Promise.all(
          names.map((n) => spawnSh(shell, `state_intent_begin ./i ${n}`)),
        );
        assert.deepEqual(
          many.map((r) => r.code),
          names.map(() => 0),
        );
        const pending = (await spawnSh(shell, `state_intent_pending ./i`)).out
          .split("\n")
          .filter(Boolean);
        assert.equal(new Set(pending).size, 9);
        // one distinct sequence number each, so the order is total
        const seqs = fs
          .readdirSync(path.join(dir, "i"))
          .filter((n) => n.endsWith(".intent"))
          .map(
            (n) =>
              fs.readFileSync(path.join(dir, "i", n), "utf8").split("\n")[0],
          );
        assert.equal(new Set(seqs).size, 9);
      });
    });
  });
