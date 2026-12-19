import * as os from "node:os";
import { expectTable } from "../src/machine/machine-test.js";
import { execRunMachine } from "../src/providers/machine/exec-run.machine.js";
import {
  EXEC_MAX_OUTPUT_BYTES,
  spawnProgram,
} from "../src/providers/machine/exec.js";

describe("the exec run machine", () => {
  const no = { refused: "no-transition" } as const;
  const none = { close: no, error: no, deadline: no, flood: no } as const;

  it("decides every pair: the first ending wins, and nothing follows one", () => {
    const decided = expectTable(execRunMachine, {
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
    expect(decided).toBe(5 * 4);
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
    expect(
      await spawnProgram({
        ...base,
        command: "sh",
        args: ["-c", "echo out; echo err >&2; exit 3"],
      }),
    ).toEqual({ end: "exited", code: 3, stdout: "out\n", stderr: "err\n" });
  });

  it("spawn-failed: the program is not there, and says so in the system's words", async () => {
    const r = await spawnProgram({
      ...base,
      command: "no-such-program-clanker",
      args: [],
    });
    expect(r.end).toBe("spawn-failed");
    expect("spawnError" in r && r.spawnError).toMatch(/ENOENT/);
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
    expect(r.end).toBe("overflowed");
    expect(r.stdout.length).toBeLessThanOrEqual(EXEC_MAX_OUTPUT_BYTES);
  });

  it("timed-out: stopped at the deadline", async () => {
    const r = await spawnProgram({
      ...base,
      command: "sh",
      args: ["-c", "sleep 30"],
      timeoutMs: 300,
    });
    expect(r.end).toBe("timed-out");
  });
});
