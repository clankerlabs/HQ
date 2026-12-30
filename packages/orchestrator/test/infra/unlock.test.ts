import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../../src/cli.js";
import {
  InfraCommandError,
  InfraDriver,
  type InfraIo,
} from "../../src/infra/driver.js";
import {
  LOCK_TIMEOUT_MS,
  classifyLock,
  lockAdvice,
} from "../../src/infra/lock.js";
import { fakeInfra } from "../helpers/fake-infra.js";

/**
 * The stage's state lock (FREE, HELD, STALE) and its verb,
 * `orchestrator infra unlock` — the command the lock error has always pointed at.
 * The program is faked; the lock lives in the fake, so a clear is observable.
 */
const CONFIG = path.join(__dirname, "fixtures", "orchestrator.config.ts");
const NOW = new Date("2026-11-26T12:00:00Z");
const MIN = 60_000;
const at = (agoMs: number) => new Date(NOW.getTime() - agoMs).toISOString();
const lockText = (when?: string) =>
  `Error: the stack is currently locked by 1 lock(s). Either wait for the other process(es) to end or delete the lock file with \`pulumi cancel\`.${when ? `\n  created by runner@ci (pid 4242) at ${when}` : ""}`;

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
    const two = `${lockText(at(2 * MIN))}\n  created by other@ci at ${at(3 * 3600_000)}`;
    expect(classifyLock(two, NOW).state).toBe("STALE");
  });

  it("recognises the error after the driver reworded the binary's command", () => {
    expect(classifyLock("run `hq infra unlock` to clear it", NOW).state).toBe(
      "HELD",
    );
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
      "hq infra unlock --config orchestrator.config.ts --stage staging --yes",
    );
  });

  it("a held lock says to wait first, with the same command", () => {
    const lines = lockAdvice(classifyLock(lockText(at(5 * MIN)), NOW), {
      config: "orchestrator.config.ts",
      stage: "staging",
    }).join("\n");
    expect(lines).toMatch(/HELD/);
    expect(lines).toMatch(/no run is active/);
    expect(lines).toContain("hq infra unlock");
  });

  it("a free state has no advice, and the binary's name never appears", () => {
    expect(
      lockAdvice(classifyLock("Error: nope", NOW), { stage: "s" }),
    ).toEqual([]);
    const all = lockAdvice(classifyLock(lockText(at(MIN * 100)), NOW), {
      stage: "s",
    }).join("\n");
    expect(all).not.toMatch(/pulumi/i);
  });
});

/** A state with ONE lock: every command but `cancel` fails while it is held. */
function lockedBackend(when = at(120 * MIN)) {
  const state = { locked: true };
  const { io, calls } = fakeInfra({
    answer: ({ args }) => {
      if (args[0] === "cancel") state.locked = false;
      return state.locked ? { code: 255, stderr: lockText(when) } : undefined;
    },
  });
  return {
    state,
    io,
    unlocks: () => calls.filter((c) => c.args[0] === "cancel"),
  };
}

describe("the driver", () => {
  const driverFor = (io: InfraIo, extra: object = {}) =>
    new InfraDriver({
      app: "fixture-app",
      cwd: fs.mkdtempSync(path.join(os.tmpdir(), "unlock-")),
      stage: "staging",
      env: {},
      state: {
        engine: async () => ({ url: "file:///nowhere", env: {} }),
        objects: () => {
          throw new Error("not asked");
        },
      },
      io,
      now: () => NOW,
      ...extra,
    });

  it("a command that fails on the lock ends with the exact unlock command", async () => {
    const b = lockedBackend();
    const d = driverFor(b.io, { config: "orchestrator.config.ts" });
    const err = await d.diff().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InfraCommandError);
    const text = (err as Error).message;
    expect(text).toContain("STALE");
    expect(text).toContain(
      "hq infra unlock --config orchestrator.config.ts --stage staging --yes",
    );
    expect(text).not.toMatch(/pulumi/);
  });

  it("clears the lock in the fake backend, after which the same command works", async () => {
    const b = lockedBackend();
    const d = driverFor(b.io);
    await expect(d.refresh()).rejects.toThrow(/locked/);
    await d.unlock();
    expect(b.state.locked).toBe(false);
    expect(b.unlocks()).toHaveLength(1);
    await expect(d.diff()).resolves.toEqual([]);
  });

  it("the failure of the unlock itself adds no advice (it would point at itself)", async () => {
    const { io } = fakeInfra({
      answer: () => ({ code: 1, stderr: lockText(at(500 * MIN)) }),
    });
    const d = driverFor(io, { config: "orchestrator.config.ts" });
    const err = (await d.unlock().catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain("--yes");
  });
});

describe("orchestrator infra unlock", () => {
  const env = {
    REPLICATOR_STATE_TOKEN: "state-token-value-123",
    ORCHESTRATOR_WORKDIR: fs.mkdtempSync(path.join(os.tmpdir(), "wd-")),
  };
  const cli = async (extra: string[], infra: InfraIo) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(["infra", "unlock", "--config", CONFIG, ...extra], {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env,
      infra,
      now: () => NOW,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("refuses without a confirmation and never spawns the unlock", async () => {
    const b = lockedBackend();
    const r = await cli(["--stage", "staging"], b.io);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--yes|--confirm/);
    expect(r.err).toContain("unlock staging");
    expect(b.state.locked).toBe(true);
    expect(b.unlocks()).toEqual([]);
  });

  it("--yes clears the lock", async () => {
    const b = lockedBackend();
    const r = await cli(["--stage", "staging", "--yes"], b.io);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/staging.*unlocked/);
    expect(b.state.locked).toBe(false);
    expect(b.unlocks().map((c) => [c.args, c.stage])).toEqual([
      [["cancel", "--yes"], "staging"],
    ]);
  });

  it("the typed stage name is a confirmation too, and exactly `unlock <stage>`", async () => {
    for (const bad of ["unlock production", "staging", "unlock staging "]) {
      const b = lockedBackend();
      const r = await cli(["--stage", "staging", "--confirm", bad], b.io);
      expect({ bad, code: r.code }).toEqual({ bad, code: 2 });
      expect(b.state.locked).toBe(true);
    }
    const b = lockedBackend();
    const r = await cli(
      ["--stage", "staging", "--confirm", "unlock staging"],
      b.io,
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
      infra: b.io,
    });
    expect(missing).toBe(2);
    expect(out.join("\n")).toMatch(/needs --config .* --stage/);
  });

  it("a failing unlock is exit 1 and says why, with no token in the output", async () => {
    const { io } = fakeInfra({
      answer: () => ({ code: 1, stderr: "no state for this stage" }),
    });
    const r = await cli(["--stage", "staging", "--yes"], io);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/unlock/);
    expect(r.out + r.err).not.toContain(env.REPLICATOR_STATE_TOKEN);
  });
});
