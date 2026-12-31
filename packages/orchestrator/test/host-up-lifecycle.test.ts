import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import { hostUpLifecycle } from "../src/host/up-lifecycle.js";
import { phase } from "../src/host/phase.js";
import type { HostUpEvent } from "../src/host/up-lifecycle.js";

/** Every (state, event) pair of the host up lifecycle is decided here. */
describe("the host up lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const none = {
    check: no,
    arm: no,
    key: no,
    open: no,
    direct: no,
    bootstrap: no,
    apply: no,
    converge: no,
    probe: no,
    strand: no,
    close: no,
    settle: no,
  } as const;

  it("decides every pair", () => {
    const decided = expectTable(hostUpLifecycle, {
      requested: { ...none, check: { to: "checked" } },
      checked: { ...none, arm: { to: "armed", effects: ["arm-expiry"] } },
      armed: { ...none, key: { to: "keyed", effects: ["ensure-keypair"] } },
      keyed: { ...none, open: { to: "opened", effects: ["open-stack"] } },
      opened: {
        ...none,
        direct: { to: "direct" },
        bootstrap: { to: "bootstrapping", effects: ["open-bootstrap-stack"] },
      },
      direct: { ...none, apply: { to: "applied", effects: ["apply-spec"] } },
      applied: {
        ...none,
        converge: { to: "converged", effects: ["converge-host"] },
      },
      converged: {
        ...none,
        settle: { to: "up", effects: ["settle-exposure"] },
      },
      bootstrapping: {
        ...none,
        apply: { to: "boot_applied", effects: ["apply-open-firewall"] },
      },
      boot_applied: {
        ...none,
        converge: { to: "boot_converged", effects: ["converge-host"] },
      },
      boot_converged: {
        ...none,
        probe: { to: "probed", effects: ["look-over-tailnet"] },
      },
      probed: {
        ...none,
        strand: { to: "stranded", effects: ["leave-22-open", "fail-loudly"] },
        close: { to: "closing", effects: ["open-closing-stack"] },
      },
      stranded: { ...none },
      closing: {
        ...none,
        apply: { to: "closed", effects: ["apply-closing-firewall"] },
      },
      closed: {
        ...none,
        settle: { to: "up", effects: ["settle-exposure"] },
      },
      up: { ...none },
    });
    expect(decided).toBe(192);
  });

  const walk = (events: readonly HostUpEvent[]) => {
    const run = phase(hostUpLifecycle);
    for (const e of events) run.fire(e);
    return run;
  };
  const prelude = ["check", "arm", "key", "open"] as const;

  it("a host the runner reaches: one apply, the converge, the settle", () => {
    expect(
      walk([...prelude, "direct", "apply", "converge", "settle"]).state,
    ).toBe("up");
  });

  it("a new host: open apply, converge, look, closing apply, settle", () => {
    expect(
      walk([
        ...prelude,
        "bootstrap",
        "apply",
        "converge",
        "probe",
        "close",
        "apply",
        "settle",
      ]).state,
    ).toBe("up");
  });

  it("a host the tailnet does not find stays open and never reaches up", () => {
    const run = walk([
      ...prelude,
      "bootstrap",
      "apply",
      "converge",
      "probe",
      "strand",
    ]);
    expect(run.state).toBe("stranded");
    expect(() => run.fire("settle")).toThrow(
      "host_up: settle is not legal in stranded (no-transition)",
    );
    expect(() => run.fire("close")).toThrow("close is not legal in stranded");
  });

  it("refuses to close 22 before the converge and the look", () => {
    const run = walk([...prelude, "bootstrap", "apply"]);
    expect(() => run.fire("close")).toThrow(
      "host_up: close is not legal in boot_applied (no-transition)",
    );
    run.fire("converge");
    expect(() => run.fire("close")).toThrow(
      "close is not legal in boot_converged",
    );
  });

  it("refuses to create anything before the expiry is armed and the key pair exists", () => {
    const run = walk(["check"]);
    expect(() => run.fire("open")).toThrow(
      "host_up: open is not legal in checked (no-transition)",
    );
    run.fire("arm");
    expect(() => run.fire("open")).toThrow("open is not legal in armed");
  });

  it("refuses the settle of a host whose converge did not run", () => {
    const run = walk([...prelude, "direct", "apply"]);
    expect(() => run.fire("settle")).toThrow("settle is not legal in applied");
  });
});
