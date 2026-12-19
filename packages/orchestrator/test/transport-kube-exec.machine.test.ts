import { expectTable } from "../src/machine/machine-test.js";
import { kubeExecMachine } from "../src/transport/kube-exec.machine.js";

describe("the kube exec machine", () => {
  const no = { refused: "no-transition" } as const;
  const none = { status: no, close: no, error: no, deadline: no } as const;

  it("decides every pair: the first ending wins, and nothing follows one", () => {
    const decided = expectTable(kubeExecMachine, {
      open: {
        status: { to: "answered" },
        // No status frame: the socket closing is a failure, never an exit.
        close: { to: "failed" },
        error: { to: "failed" },
        deadline: { to: "failed", effects: ["close-socket"] },
      },
      answered: {
        status: { to: "answered" },
        close: { to: "exited" },
        error: { to: "failed" },
        deadline: { to: "failed", effects: ["close-socket"] },
      },
      exited: none,
      failed: none,
    });
    expect(decided).toBe(4 * 4);
  });
});
