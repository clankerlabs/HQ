import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as os from "node:os";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { execRunLifecycle } from "../src/providers/machine/exec-run-lifecycle.ts";
import {
  EXEC_MAX_OUTPUT_BYTES,
  spawnProgram,
} from "../src/providers/machine/exec.ts";

describe("the exec run lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const none = { close: no, error: no, deadline: no, flood: no } as const;

  it("decides every pair: the first ending wins, and nothing follows one", () => {
    const decided = expectTable(execRunLifecycle, {
      running: {
        close: { to: "exited" },
        error: { to: "spawn-failed" },
        deadline: { to: "timed-out", effects: ["kill-group"] },
        flood: { to: "overflowed", effects: ["kill-group"] },
      },
      exited: none,
      "spawn-failed": none,
      "timed-out": none,
      overflowed: none,
    });
    assert.equal(decided, 5 * 4);
  });
});

describe("a run of the program, ended each way", () => {
  const base = {
    cwd: os.tmpdir(),
    env: { PATH: process.env.PATH! },
    stdin: "",
    timeoutMs: 5000,
  };

  it("exited: its code and its output", async () => {
    assert.deepEqual(
      await spawnProgram({
        ...base,
        command: "sh",
        args: ["-c", "echo out; echo err >&2; exit 3"],
      }),
      { end: "exited", code: 3, stdout: "out\n", stderr: "err\n" },
    );
  });

  it("spawn-failed: the program is not there, and says so in the system's words", async () => {
    const r = await spawnProgram({
      ...base,
      command: "no-such-program-clanker",
      args: [],
    });
    assert.ok(r.end === "spawn-failed");
    assert.match(r.spawnError, /ENOENT/);
  });

  it("overflowed: more than an answer may be, stopped, with what was kept", async () => {
    const r = await spawnProgram({
      ...base,
      command: "node",
      args: [
        "-e",
        `process.stdout.write("x".repeat(${EXEC_MAX_OUTPUT_BYTES + 10}))`,
      ],
    });
    assert.equal(r.end, "overflowed");
    assert.ok(r.stdout.length <= EXEC_MAX_OUTPUT_BYTES);
  });

  it("timed-out: stopped at the deadline", async () => {
    const r = await spawnProgram({
      ...base,
      command: "sh",
      args: ["-c", "sleep 30"],
      timeoutMs: 300,
    });
    assert.equal(r.end, "timed-out");
  });
});
