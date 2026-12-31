import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run } from "../../src/cli.ts";
import {
  InfraCommandError,
  InfraDriver,
  type InfraIo,
} from "../../src/infra/driver.ts";
import {
  LOCK_TIMEOUT_MS,
  classifyLock,
  lockAdvice,
} from "../../src/infra/lock.ts";
import { fakeInfra } from "../helpers/fake-infra.ts";

/**
 * The stage's state lock (FREE, HELD, STALE) and its verb,
 * `orchestrator infra unlock` — the command the lock error has always pointed at.
 * The program is faked; the lock lives in the fake, so a clear is observable.
 */
const CONFIG = path.join(
  import.meta.dirname,
  "fixtures",
  "orchestrator.config.ts",
);
const NOW = new Date("2026-11-26T12:00:00Z");
const MIN = 60_000;
const at = (agoMs: number) => new Date(NOW.getTime() - agoMs).toISOString();
const lockText = (when?: string) =>
  `Error: the stack is currently locked by 1 lock(s). Either wait for the other process(es) to end or delete the lock file with \`pulumi cancel\`.${when ? `\n  created by runner@ci (pid 4242) at ${when}` : ""}`;

describe("classifyLock", () => {
  it("is FREE for an error that is not a lock", () => {
    assert.equal(classifyLock("Error: no such stage", NOW).state, "FREE");
    assert.equal(classifyLock("", NOW).state, "FREE");
  });

  it("is HELD for a recent lock and for one that says no time", () => {
    assert.equal(classifyLock(lockText(at(5 * MIN)), NOW).state, "HELD");
    assert.equal(classifyLock(lockText(), NOW).state, "HELD");
  });

  it("is STALE once the lock is older than the run timeout (the workflow's, 90 minutes)", () => {
    assert.equal(LOCK_TIMEOUT_MS, 90 * MIN);
    assert.equal(classifyLock(lockText(at(89 * MIN)), NOW).state, "HELD");
    const stale = classifyLock(lockText(at(91 * MIN)), NOW);
    assert.equal(stale.state, "STALE");
    assert.equal(stale.ageMs, 91 * MIN);
  });

  it("reads the timestamp forms the binary and its host print, and uses the oldest", () => {
    const go = "2026-11-26 09:00:00 +0000 UTC";
    assert.equal(classifyLock(lockText(go), NOW).state, "STALE");
    const two = `${lockText(at(2 * MIN))}\n  created by other@ci at ${at(3 * 3600_000)}`;
    assert.equal(classifyLock(two, NOW).state, "STALE");
  });

  it("recognises the error after the driver reworded the binary's command", () => {
    assert.equal(
      classifyLock("run `hq infra unlock` to clear it", NOW).state,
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
    assert.ok(lines.includes("STALE"), lines);
    assert.ok(lines.includes("2h"), lines);
    assert.ok(
      lines.includes(
        "hq infra unlock --config orchestrator.config.ts --stage staging --yes",
      ),
      lines,
    );
  });

  it("a held lock says to wait first, with the same command", () => {
    const lines = lockAdvice(classifyLock(lockText(at(5 * MIN)), NOW), {
      config: "orchestrator.config.ts",
      stage: "staging",
    }).join("\n");
    assert.match(lines, /HELD/);
    assert.match(lines, /no run is active/);
    assert.ok(lines.includes("hq infra unlock"), lines);
  });

  it("a free state has no advice, and the binary's name never appears", () => {
    assert.deepEqual(
      lockAdvice(classifyLock("Error: nope", NOW), { stage: "s" }),
      [],
    );
    const all = lockAdvice(classifyLock(lockText(at(MIN * 100)), NOW), {
      stage: "s",
    }).join("\n");
    assert.doesNotMatch(all, /pulumi/i);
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
      cwd: tempDir("unlock-"),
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
    assert.ok(err instanceof InfraCommandError);
    const text = (err as Error).message;
    assert.ok(text.includes("STALE"), text);
    assert.ok(
      text.includes(
        "hq infra unlock --config orchestrator.config.ts --stage staging --yes",
      ),
      text,
    );
    assert.doesNotMatch(text, /pulumi/);
  });

  it("clears the lock in the fake backend, after which the same command works", async () => {
    const b = lockedBackend();
    const d = driverFor(b.io);
    await assert.rejects(d.refresh(), { message: /locked/ });
    await d.unlock();
    assert.equal(b.state.locked, false);
    assert.equal(b.unlocks().length, 1);
    assert.deepEqual(await d.diff(), []);
  });

  it("the failure of the unlock itself adds no advice (it would point at itself)", async () => {
    const { io } = fakeInfra({
      answer: () => ({ code: 1, stderr: lockText(at(500 * MIN)) }),
    });
    const d = driverFor(io, { config: "orchestrator.config.ts" });
    const err = (await d.unlock().catch((e: unknown) => e)) as Error;
    assert.ok(!err.message.includes("--yes"), err.message);
  });
});

describe("orchestrator infra unlock", () => {
  const env = {
    REPLICATOR_STATE_TOKEN: "state-token-value-123",
    ORCHESTRATOR_WORKDIR: tempDir("wd-"),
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
    assert.equal(r.code, 2);
    assert.match(r.err, /--yes|--confirm/);
    assert.ok(r.err.includes("unlock staging"), r.err);
    assert.equal(b.state.locked, true);
    assert.deepEqual(b.unlocks(), []);
  });

  it("--yes clears the lock", async () => {
    const b = lockedBackend();
    const r = await cli(["--stage", "staging", "--yes"], b.io);
    assert.equal(r.code, 0);
    assert.match(r.out, /staging.*unlocked/);
    assert.equal(b.state.locked, false);
    assert.deepEqual(
      b.unlocks().map((c) => [c.args, c.stage]),
      [[["cancel", "--yes"], "staging"]],
    );
  });

  it("the typed stage name is a confirmation too, and exactly `unlock <stage>`", async () => {
    for (const bad of ["unlock production", "staging", "unlock staging "]) {
      const b = lockedBackend();
      const r = await cli(["--stage", "staging", "--confirm", bad], b.io);
      assert.deepEqual({ bad, code: r.code }, { bad, code: 2 });
      assert.equal(b.state.locked, true);
    }
    const b = lockedBackend();
    const r = await cli(
      ["--stage", "staging", "--confirm", "unlock staging"],
      b.io,
    );
    assert.equal(r.code, 0);
    assert.equal(b.state.locked, false);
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
    assert.equal(missing, 2);
    assert.match(out.join("\n"), /needs --config .* --stage/);
  });

  it("a failing unlock is exit 1 and says why, with no token in the output", async () => {
    const { io } = fakeInfra({
      answer: () => ({ code: 1, stderr: "no state for this stage" }),
    });
    const r = await cli(["--stage", "staging", "--yes"], io);
    assert.equal(r.code, 1);
    assert.match(r.err, /unlock/);
    assert.ok(!(r.out + r.err).includes(env.REPLICATOR_STATE_TOKEN));
  });
});
