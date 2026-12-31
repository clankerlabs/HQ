import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { hostUpLifecycle } from "../src/host/up-lifecycle.ts";
import { phase } from "../src/host/phase.ts";
import type { HostUpEvent } from "../src/host/up-lifecycle.ts";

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
    assert.equal(decided, 192);
  });

  const walk = (events: readonly HostUpEvent[]) => {
    const run = phase(hostUpLifecycle);
    for (const e of events) run.fire(e);
    return run;
  };
  const prelude = ["check", "arm", "key", "open"] as const;

  it("a host the runner reaches: one apply, the converge, the settle", () => {
    assert.equal(
      walk([...prelude, "direct", "apply", "converge", "settle"]).state,
      "up",
    );
  });

  it("a new host: open apply, converge, look, closing apply, settle", () => {
    assert.equal(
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
      "up",
    );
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
    assert.equal(run.state, "stranded");
    assert.throws(() => run.fire("settle"), {
      message: /host_up: settle is not legal in stranded \(no-transition\)/,
    });
    assert.throws(() => run.fire("close"), {
      message: /close is not legal in stranded/,
    });
  });

  it("refuses to close 22 before the converge and the look", () => {
    const run = walk([...prelude, "bootstrap", "apply"]);
    assert.throws(() => run.fire("close"), {
      message: /host_up: close is not legal in boot_applied \(no-transition\)/,
    });
    run.fire("converge");
    assert.throws(() => run.fire("close"), {
      message: /close is not legal in boot_converged/,
    });
  });

  it("refuses to create anything before the expiry is armed and the key pair exists", () => {
    const run = walk(["check"]);
    assert.throws(() => run.fire("open"), {
      message: /host_up: open is not legal in checked \(no-transition\)/,
    });
    run.fire("arm");
    assert.throws(() => run.fire("open"), {
      message: /open is not legal in armed/,
    });
  });

  it("refuses the settle of a host whose converge did not run", () => {
    const run = walk([...prelude, "direct", "apply"]);
    assert.throws(() => run.fire("settle"), {
      message: /settle is not legal in applied/,
    });
  });
});
