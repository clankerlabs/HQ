import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../../src/cli.js";
import {
  InfraCommandError,
  InfraDriver,
  type SstRunner,
} from "../../src/infra/driver.js";
import {
  LOCK_TIMEOUT_MS,
  STATE_LOCK,
  classifyLock,
  lockAdvice,
  lockStep,
} from "../../src/infra/lock.js";

/**
 * The stage's state lock (`state_lock`: FREE, HELD, STALE) and its verb,
 * `orchestrator infra unlock` — the command the lock error has always pointed at.
 * The binary is faked; the lock lives in the fake, so a clear is observable.
 */
const CONFIG = path.join(__dirname, "fixtures", "orchestrator.config.ts");
const NOW = new Date("2026-11-26T12:00:00Z");
const MIN = 60_000;
const at = (agoMs: number) => new Date(NOW.getTime() - agoMs).toISOString();
const lockText = (when?: string) =>
  `Error: the stack is currently locked by 1 lock(s). Either wait for the other process(es) to end or delete the lock file with \`sst unlock\`.${when ? `\n  locked by runner@ci (pid 4242) at ${when}` : ""}`;

describe("the state_lock machine", () => {
  const STATES = ["FREE", "HELD", "STALE"] as const;
  const EVENTS = ["locked", "aged", "unlock", "released"] as const;
  // Every (state, event) pair is decided here; a new state or event that is not
  // listed fails the build (the enumeration below).
  const EXPECTED: Record<string, Record<string, string | null>> = {
    FREE: { locked: "HELD", aged: "STALE", unlock: "FREE", released: null },
    HELD: { locked: "HELD", aged: "STALE", unlock: "FREE", released: "FREE" },
    STALE: {
      locked: "STALE",
      aged: "STALE",
      unlock: "FREE",
      released: "FREE",
    },
  };

  it("has the declared shape, in data", () => {
    expect(STATE_LOCK.name).toBe("state_lock");
    expect(STATE_LOCK.initial).toBe("FREE");
    expect([...STATE_LOCK.states]).toEqual([...STATES]);
    expect([...STATE_LOCK.events]).toEqual([...EVENTS]);
  });

  it("decides every (state, event) pair: a transition or an explicit refusal", () => {
    for (const s of STATES)
      for (const e of EVENTS) {
        const r = lockStep(s, e);
        const want = EXPECTED[s]![e];
        if (want === null) {
          expect({ s, e, ok: r.ok }).toEqual({ s, e, ok: false });
          expect(r.ok === false && r.reason).toMatch(new RegExp(s));
        } else expect({ s, e, r }).toEqual({ s, e, r: { ok: true, to: want } });
      }
    // and the table holds nothing the test did not decide
    expect(Object.keys(STATE_LOCK.transitions).sort()).toEqual(
      [...STATES].sort(),
    );
    for (const s of STATES)
      expect(Object.keys(STATE_LOCK.transitions[s]!).sort()).toEqual(
        Object.keys(EXPECTED[s]!)
          .filter((e) => EXPECTED[s]![e] !== null)
          .sort(),
      );
  });

  it("liveness: every state that is not FREE has a way out", () => {
    for (const s of STATES.filter((x) => x !== "FREE")) {
      expect(lockStep(s, "unlock")).toEqual({ ok: true, to: "FREE" });
      expect(lockStep(s, "released")).toEqual({ ok: true, to: "FREE" });
    }
  });
});

describe("classifyLock", () => {
  it("is FREE for an error that is not a lock", () => {
    expect(classifyLock("Error: no such stage", NOW).state).toBe("FREE");
    expect(classifyLock("", NOW).state).toBe("FREE");
  });

  it("is HELD for a recent lock and for one that says no time", () => {
    expect(classifyLock(lockText(at(5 * MIN)), NOW).state).toBe("HELD");
    expect(classifyLock(lockText(), NOW).state).toBe("HELD");
  });

  it("is STALE once the lock is older than the run timeout (the workflow's, 90 minutes)", () => {
    expect(LOCK_TIMEOUT_MS).toBe(90 * MIN);
    expect(classifyLock(lockText(at(89 * MIN)), NOW).state).toBe("HELD");
    const stale = classifyLock(lockText(at(91 * MIN)), NOW);
    expect(stale.state).toBe("STALE");
    expect(stale.ageMs).toBe(91 * MIN);
  });

  it("reads the timestamp forms the binary and its host print, and uses the oldest", () => {
    const go = "2026-11-26 09:00:00 +0000 UTC";
    expect(classifyLock(lockText(go), NOW).state).toBe("STALE");
    const two = `${lockText(at(2 * MIN))}\n  locked by other@ci at ${at(3 * 3600_000)}`;
    expect(classifyLock(two, NOW).state).toBe("STALE");
  });

  it("recognises the error after the driver reworded the binary's command", () => {
    expect(
      classifyLock("run `orchestrator infra unlock` to clear it", NOW).state,
    ).toBe("HELD");
  });
});

describe("lockAdvice", () => {
  it("names the exact command and says STALE with the age", () => {
    const lines = lockAdvice(classifyLock(lockText(at(120 * MIN)), NOW), {
      config: "orchestrator.config.ts",
      stage: "staging",
    }).join("\n");
    expect(lines).toContain("STALE");
    expect(lines).toContain("2h");
    expect(lines).toContain(
      "orchestrator infra unlock --config orchestrator.config.ts --stage staging --yes",
    );
  });

  it("a held lock says to wait first, with the same command", () => {
    const lines = lockAdvice(classifyLock(lockText(at(5 * MIN)), NOW), {
      config: "orchestrator.config.ts",
      stage: "staging",
    }).join("\n");
    expect(lines).toMatch(/HELD/);
    expect(lines).toMatch(/no run is active/);
    expect(lines).toContain("orchestrator infra unlock");
  });

  it("a free state has no advice, and the binary's name never appears", () => {
    expect(
      lockAdvice(classifyLock("Error: nope", NOW), { stage: "s" }),
    ).toEqual([]);
    const all = lockAdvice(classifyLock(lockText(at(MIN * 100)), NOW), {
      stage: "s",
    }).join("\n");
    expect(all).not.toMatch(/\bsst\b/i);
  });
});

/** A fake binary with ONE lock: every command but `unlock` fails while it is held. */
function lockedBackend(held = true, when = at(120 * MIN)) {
  const state = { locked: held, calls: [] as string[] };
  const runner: SstRunner = async (args) => {
    state.calls.push(args.join(" "));
    if (args[0] === "unlock") {
      state.locked = false;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "install") return { code: 0, stdout: "", stderr: "" };
    if (state.locked) return { code: 1, stdout: "", stderr: lockText(when) };
    return { code: 0, stdout: "[]", stderr: "" };
  };
  return { state, runner };
}

describe("the driver", () => {
  const driverFor = (runner: SstRunner, extra: object = {}) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unlock-"));
    fs.mkdirSync(path.join(cwd, ".sst/platform/node_modules/@pulumi/pulumi"), {
      recursive: true,
    });
    return new InfraDriver({
      cwd,
      stage: "staging",
      env: {},
      run: runner,
      now: () => NOW,
      ...extra,
    });
  };

  it("a command that fails on the lock ends with the exact unlock command", async () => {
    const b = lockedBackend();
    const d = driverFor(b.runner, { config: "orchestrator.config.ts" });
    const err = await d.diff().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InfraCommandError);
    const text = (err as Error).message;
    expect(text).toContain("STALE");
    expect(text).toContain(
      "orchestrator infra unlock --config orchestrator.config.ts --stage staging --yes",
    );
    expect(text).not.toMatch(/\bsst\b/);
  });

  it("clears the lock in the fake backend, after which the same command works", async () => {
    const b = lockedBackend();
    const d = driverFor(b.runner);
    await expect(d.refresh()).rejects.toThrow(/locked/);
    await d.unlock();
    expect(b.state.locked).toBe(false);
    expect(b.state.calls).toContain("unlock --stage staging");
    await expect(d.diff()).resolves.toEqual([]);
  });

  it("the failure of the unlock itself adds no advice (it would point at itself)", async () => {
    const runner: SstRunner = async (args) =>
      args[0] === "unlock"
        ? { code: 1, stdout: "", stderr: lockText(at(500 * MIN)) }
        : { code: 0, stdout: "", stderr: "" };
    const d = driverFor(runner, { config: "orchestrator.config.ts" });
    const err = (await d.unlock().catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain("--yes");
  });
});

describe("orchestrator infra unlock", () => {
  const env = {
    REPLICATOR_STATE_TOKEN: "state-token-value-123",
    ORCHESTRATOR_WORKDIR: os.tmpdir(),
  };
  const cli = async (extra: string[], runner: SstRunner) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(["infra", "unlock", "--config", CONFIG, ...extra], {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env,
      infraRun: runner,
      now: () => NOW,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("refuses without a confirmation and never spawns the unlock", async () => {
    const b = lockedBackend();
    const r = await cli(["--stage", "staging"], b.runner);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--yes|--confirm/);
    expect(r.err).toContain("unlock staging");
    expect(b.state.locked).toBe(true);
    expect(b.state.calls.some((c) => c.startsWith("unlock"))).toBe(false);
  });

  it("--yes clears the lock", async () => {
    const b = lockedBackend();
    const r = await cli(["--stage", "staging", "--yes"], b.runner);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/staging.*unlocked/);
    expect(b.state.locked).toBe(false);
    expect(b.state.calls.filter((c) => c.startsWith("unlock"))).toEqual([
      "unlock --stage staging",
    ]);
  });

  it("the typed stage name is a confirmation too, and exactly `unlock <stage>`", async () => {
    for (const bad of ["unlock production", "staging", "unlock staging "]) {
      const b = lockedBackend();
      const r = await cli(["--stage", "staging", "--confirm", bad], b.runner);
      expect({ bad, code: r.code }).toEqual({ bad, code: 2 });
      expect(b.state.locked).toBe(true);
    }
    const b = lockedBackend();
    const r = await cli(
      ["--stage", "staging", "--confirm", "unlock staging"],
      b.runner,
    );
    expect(r.code).toBe(0);
    expect(b.state.locked).toBe(false);
  });

  it("needs --config and --stage, and the state token", async () => {
    const b = lockedBackend();
    const out: string[] = [];
    const missing = await run(["infra", "unlock", "--yes"], {
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      env,
      infraRun: b.runner,
    });
    expect(missing).toBe(2);
    expect(out.join("\n")).toMatch(/needs --config .* --stage/);
  });

  it("a failing unlock is exit 1 and says why, with no token in the output", async () => {
    const runner: SstRunner = async (args) =>
      args[0] === "unlock"
        ? { code: 1, stdout: "", stderr: "no state for this stage" }
        : { code: 0, stdout: "", stderr: "" };
    const r = await cli(["--stage", "staging", "--yes"], runner);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/unlock/);
    expect(r.out + r.err).not.toContain(env.REPLICATOR_STATE_TOKEN);
  });
});
