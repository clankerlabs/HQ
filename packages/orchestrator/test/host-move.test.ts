import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { gatewayRefEntriesFor } from "../src/schema/gateway-config.ts";
import { appCallbackUrl } from "../src/setup/github-app.ts";
import { exampleHostSpec } from "./helpers/specs.ts";
import type { GatewayInventory } from "../src/host/gateway-data.ts";
import { GatewayRestoreRefused } from "../src/host/gateway-data.ts";
import {
  assertTwoMachines,
  gatewayReplacement,
  realMoveSteps,
  handoverLines,
  moveGatewayData,
  secretsToCarry,
  MoveError,
  MoveRefusal,
  readRecord,
  recordPath,
  renderMove,
  runMove,
  type MovePlan,
  type MoveRecord,
  type MoveSteps,
} from "../src/host/move.ts";

const PLAN: MovePlan = {
  problems: [],
  lines: ["gateway: 1 KiB of data"],
  pods: ["pod-ada"],
};

/** Fake steps that record what was called; `die` throws at the named step (a kill), `refuse` a refusal. */
function fakeSteps(
  calls: string[],
  o: {
    die?: string;
    refuse?: { at: string; kind: "refused" | "mismatch"; why: string };
    plan?: MovePlan;
    notStarted?: string[];
  } = {},
): MoveSteps {
  const at = async (name: string): Promise<void> => {
    calls.push(name);
    if (o.die === name) throw new Error(`killed at ${name}`);
    if (o.refuse?.at === name)
      throw new MoveRefusal(o.refuse.kind, [o.refuse.why]);
  };
  return {
    plan: async () => {
      calls.push("plan");
      return o.plan ?? PLAN;
    },
    bringTargetUp: () => at("bringTargetUp"),
    freeze: async (_p, _r, intent) => {
      intent(["gateway", "pod-ada-dev-1"]);
      await at("freeze");
    },
    copy: async (_p, _r, progress) => {
      progress.gateway("started");
      await at("copy");
      progress.gateway("done", {
        workspaces: 1,
        boards: 2,
        signIns: 3,
        connections: 0,
        hooks: 0,
      });
      progress.volume("pod-ada_repo-data", "a".repeat(64));
    },
    cutOver: () => at("cutOver"),
    verify: () => at("verify"),
    unfreeze: async (names) => {
      calls.push(`unfreeze:${names.join(",")}`);
      return {
        started: o.notStarted ? [] : names,
        notStarted: o.notStarted ?? [],
      };
    },
    handover: async () => {
      calls.push("handover");
      return ["add the callback", "hq login --server https://x"];
    },
  };
}

let root: string;
beforeEach(() => {
  root = tempDir("hq-move-");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const run = (steps: MoveSteps, extra: object = {}) =>
  runMove({
    root,
    from: "a",
    to: "b",
    steps,
    newId: () => "0123456789ab",
    ...extra,
  });
const record = (): MoveRecord =>
  JSON.parse(fs.readFileSync(recordPath(root, "a", "b"), "utf8")) as MoveRecord;

describe("hq host move: the driver", () => {
  it("takes `started` back when the restore changed nothing", async () => {
    const steps = fakeSteps([]);
    steps.copy = async (_p, _r, progress) => {
      progress.gateway("started");
      progress.gateway(undefined);
      throw new MoveRefusal("refused", ["somebody's data"]);
    };
    const r = await run(steps);
    assert.deepEqual(r.problems, ["somebody's data"]);
    assert.equal(record().progress.gateway, undefined);
  });
  it("runs every step in order and ends verified with the handover", async () => {
    const calls: string[] = [];
    const r = await run(fakeSteps(calls));
    assert.equal(r.ok, true);
    assert.equal(r.state, "verified");
    assert.deepEqual(calls, [
      "plan",
      "bringTargetUp",
      "freeze",
      "copy",
      "cutOver",
      "verify",
      "handover",
    ]);
    assert.deepEqual(r.handover, [
      "add the callback",
      "hq login --server https://x",
    ]);
    assert.equal(record().state, "verified");
    assert.ok(renderMove(r).includes("what you do now:"));
  });

  it("keeps a record of names and digests only, ignored by git", async () => {
    await run(fakeSteps([]));
    const text = fs.readFileSync(recordPath(root, "a", "b"), "utf8");
    assert.deepEqual(
      Object.keys(JSON.parse(text) as object).sort(),
      [
        "frozen",
        "from",
        "id",
        "pods",
        "progress",
        "state",
        "to",
        "version",
      ].sort(),
    );
    assert.equal(
      fs.readFileSync(
        path.join(root, ".orchestrator", "move", "..", ".gitignore"),
        "utf8",
      ),
      "*\n",
    );
    assert.equal(
      (fs.statSync(recordPath(root, "a", "b")).mode & 0o777).toString(8),
      "600",
    );
  });

  // A run killed between any two steps resumes where it stopped and never redoes a finished step.
  const steps = [
    "bringTargetUp",
    "freeze",
    "copy",
    "cutOver",
    "verify",
  ] as const;
  const stateBefore: Record<(typeof steps)[number], string> = {
    bringTargetUp: "planned",
    freeze: "target_up",
    copy: "frozen",
    cutOver: "copied",
    verify: "cut_over",
  };
  for (const die of steps) {
    it(`a run killed in ${die} resumes at ${stateBefore[die]}`, async () => {
      const first: string[] = [];
      await assert.rejects(run(fakeSteps(first, { die })), (e: Error) =>
        e.message.includes(`killed at ${die}`),
      );
      assert.equal(record().state, stateBefore[die]);
      const second: string[] = [];
      const r = await run(fakeSteps(second));
      assert.equal(r.ok, true);
      assert.equal(r.previous, stateBefore[die]);
      // Every step before the one that died is NOT called again.
      const done = steps.slice(0, steps.indexOf(die));
      for (const s of done) assert.ok(!second.includes(s));
      assert.ok(second.includes(die));
      assert.equal(record().id, "0123456789ab");
    });
  }

  it("a freeze that died keeps the names it meant to stop, for --unfreeze", async () => {
    await assert.rejects(run(fakeSteps([], { die: "freeze" })));
    assert.deepEqual(record().frozen, ["gateway", "pod-ada-dev-1"]);
    const calls: string[] = [];
    const r = await run(fakeSteps(calls), { unfreeze: true });
    assert.deepEqual(calls, ["unfreeze:gateway,pod-ada-dev-1"]);
    assert.equal(r.state, "target_up");
    assert.deepEqual(r.problems, []);
    assert.deepEqual(record().frozen, []);
  });

  it("plan problems refuse before anything changes", async () => {
    const calls: string[] = [];
    const r = await run(
      fakeSteps(calls, {
        plan: { ...PLAN, problems: ["pod-x is a single container"] },
      }),
    );
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, ["pod-x is a single container"]);
    assert.deepEqual(calls, ["plan"]);
    assert.equal(record().state, "planned");
    assert.ok(r.next[0]?.includes("fix what is listed"));
  });

  it("a refusal in a step stays at that state and says how to go back once something is stopped", async () => {
    const r = await run(
      fakeSteps([], {
        refuse: { at: "copy", kind: "mismatch", why: "digest differs" },
      }),
    );
    assert.equal(r.ok, false);
    assert.equal(r.state, "frozen");
    assert.deepEqual(r.problems, ["digest differs"]);
    assert.ok(r.next.join("\n").includes("--unfreeze"));
    // The next run resumes at the copy and finishes.
    const again = await run(fakeSteps([]));
    assert.equal(again.ok, true);
    assert.equal(again.previous, "frozen");
  });

  it("--dry-run reads the plan and writes nothing", async () => {
    const calls: string[] = [];
    const r = await run(fakeSteps(calls), { dryRun: true });
    assert.deepEqual(calls, ["plan"]);
    assert.equal(r.state, "planned");
    assert.equal(fs.existsSync(recordPath(root, "a", "b")), false);
    assert.ok(r.next[0]?.includes("hq host move --from a --to b"));
  });

  it("--unfreeze after the copy starts the source again and the copy is made again", async () => {
    await assert.rejects(run(fakeSteps([], { die: "cutOver" })));
    assert.equal(record().state, "copied");
    const calls: string[] = [];
    const r = await run(fakeSteps(calls), { unfreeze: true });
    assert.equal(r.state, "target_up");
    assert.deepEqual(record().progress.volumes, {});
    assert.equal(record().progress.gateway, "started");
    // The move can then be run again from the top, and finishes.
    assert.equal((await run(fakeSteps([]))).ok, true);
  });

  it("--unfreeze names what did not start", async () => {
    await assert.rejects(run(fakeSteps([], { die: "copy" })));
    const r = await run(fakeSteps([], { notStarted: ["gateway"] }), {
      unfreeze: true,
    });
    assert.ok(r.problems[0]?.includes("did not start again on a: gateway"));
    assert.equal(record().state, "frozen");
  });

  it("--unfreeze before anything was stopped says so", async () => {
    const r = await run(fakeSteps([]), { unfreeze: true });
    assert.ok(r.problems[0]?.includes("has not stopped anything"));
    assert.equal(fs.existsSync(recordPath(root, "a", "b")), false);
  });

  it("a verified move reports its handover again, and --unfreeze starts the source with a warning", async () => {
    await run(fakeSteps([]));
    const calls: string[] = [];
    const again = await run(fakeSteps(calls));
    assert.deepEqual(calls, ["handover"]);
    assert.equal(again.ok, true);
    const back = await run(fakeSteps([]), { unfreeze: true });
    assert.ok(back.done.join("\n").includes("serves the same people"));
    assert.equal(back.state, "verified");
  });

  it("refuses the same host, a bad id, and a record that is not this move's", async () => {
    await assert.rejects(
      runMove({ root, from: "a", to: "a", steps: fakeSteps([]) }),
      MoveError,
    );
    await assert.rejects(
      runMove({ root, from: "../a", to: "b", steps: fakeSteps([]) }),
      { message: /host id/ },
    );
    fs.mkdirSync(path.dirname(recordPath(root, "a", "b")), { recursive: true });
    fs.writeFileSync(recordPath(root, "a", "b"), "not json");
    await assert.rejects(run(fakeSteps([])), { message: /not JSON/ });
    fs.writeFileSync(
      recordPath(root, "a", "b"),
      JSON.stringify({ version: 1, from: "a", to: "c" }),
    );
    await assert.rejects(run(fakeSteps([])), {
      message: /not the record of this move/,
    });
    assert.equal(readRecord(path.join(root, "none"), "a", "b"), undefined);
  });

  it("refuses to write over a record another run moved", async () => {
    const steps = fakeSteps([]);
    const other = steps.freeze;
    steps.freeze = async (p, r, i) => {
      await other(p, r, i);
      fs.writeFileSync(recordPath(root, "a", "b"), "changed");
    };
    await assert.rejects(run(steps), {
      message: /changed while this run was working/,
    });
  });
});

describe("hq host move: what is carried and what a person does after", () => {
  const from = exampleHostSpec();
  const moved = (over: {
    zone: string;
    gateway: string;
    dns?: "manual";
  }): HostSpec =>
    HostSpecSchema.parse({
      ...structuredClone(from),
      id: "next-host",
      namePrefix: "next-host",
      dns: over.dns
        ? { provider: over.dns, zones: [over.zone] }
        : { ...from.dns, zones: [over.zone] },
      gateway: { ...from.gateway, host: over.gateway },
    });

  it("carries the gateway's stored values, by the names each host reads, and nothing of the host's own", () => {
    const to = moved({ zone: "next.example", gateway: "api.next.example" });
    const carried = secretsToCarry(from, to, []);
    const names = carried.map((c) => c.target);
    // The keys the data is sealed and signed under, and the App.
    for (const n of [
      "gatewayConnectKey",
      "gatewayAppId",
      "gatewayAppPrivateKey",
    ])
      assert.ok(names.includes(n));
    // Cloud and ssh credentials belong to the host they open: never copied.
    assert.equal(
      names.some((n) => /hcloud|hetzner|ssh/i.test(n)),
      false,
    );
    assert.equal(
      carried.every((c) => c.source === c.target),
      true,
    );
    // A target that reads another name for a row is written under ITS name.
    const renamed = HostSpecSchema.parse({
      ...structuredClone(to),
      gateway: { ...to.gateway, connectKeyFrom: "secret:otherConnectKey" },
    });
    const c = secretsToCarry(from, renamed, []).find(
      (x) => x.target === "otherConnectKey",
    );
    assert.equal(c?.source, "gatewayConnectKey");
    // No gateway on the target: nothing of one is carried.
    assert.deepEqual(
      secretsToCarry(from, { ...to, gateway: undefined }, []),
      [],
    );
  });

  it("never carries the gateway's identity key: each gateway signs with its own", () => {
    const withIdentity = (id: string): HostSpec =>
      HostSpecSchema.parse({
        ...structuredClone(from),
        id: `h-${id}`,
        namePrefix: `h-${id}`,
        gateway: { ...from.gateway, identity: { id } },
      });
    const source = withIdentity("alpha");
    // The row exists on the source: without this the test would pass for the wrong reason.
    const rows = gatewayRefEntriesFor(source.gateway!).map((r) => r.env);
    assert.ok(rows.includes("GATEWAY_IDENTITY_KEY"));
    for (const target of [
      withIdentity("beta"),
      withIdentity("alpha"),
      moved({ zone: "next.example", gateway: "api.next.example" }),
    ]) {
      const names = secretsToCarry(source, target, []).flatMap((c) => [
        c.source,
        c.target,
      ]);
      assert.ok(!names.includes("gatewayIdentityKey"));
      assert.equal(
        names.some((n) => /identity/i.test(n)),
        false,
      );
      // What the target does read still moves.
      assert.ok(names.includes("gatewayConnectKey"));
    }
  });

  it("prints the DNS records, the App's callback and the new --server, with the exact values", () => {
    const to = moved({
      zone: "next.example",
      gateway: "api.next.example",
      dns: "manual",
    });
    const lines = handoverLines({ from, to, address: "203.0.113.7", hooks: 2 });
    const text = lines.join("\n");
    assert.ok(text.includes("*.next.example  A  203.0.113.7"), text);
    assert.ok(text.includes(`add this callback URL to the GitHub App`), text);
    assert.ok(text.includes(`${appCallbackUrl(to)}`), text);
    assert.match(appCallbackUrl(to), /^https:\/\/.+\/auth\/callback\/github$/);
    assert.ok(
      text.includes("`hq login --server https://api.next.example`"),
      text,
    );
    assert.ok(text.includes("2 incoming hook URL(s)"), text);
    assert.ok(
      text.includes(`--from ${from.id} --to next-host --unfreeze --yes`),
      text,
    );
    assert.ok(text.includes("was only stopped"), text);
    // An IPv6 address is a AAAA record.
    assert.ok(
      handoverLines({ from, to, address: "2001:db8::1", hooks: 0 })
        .join("\n")
        .includes("AAAA  2001:db8::1"),
    );
  });

  it("asks for no callback or login when the name did not change, and no records without an address", () => {
    const same = HostSpecSchema.parse({
      ...structuredClone(from),
      id: "copy",
      namePrefix: "copy",
    });
    const text = handoverLines({
      from,
      to: same,
      address: undefined,
      hooks: 0,
    }).join("\n");
    assert.ok(!text.includes("callback URL"), text);
    assert.ok(!text.includes("DNS record"), text);
    assert.ok(!text.includes("(it was"), text);
  });
});

describe("hq host move: the target's gateway data is never replaced unless it is the move's own", () => {
  const counts = {
    workspaces: 2,
    boards: 3,
    signIns: 1,
    connections: 1,
    hooks: 0,
  };
  const inventory = (
    over: Partial<GatewayInventory> = {},
  ): GatewayInventory => ({
    ...counts,
    apps: 0,
    holdsData: true,
    bytes: 10,
    ...over,
  });
  const empty = inventory({
    workspaces: 0,
    boards: 0,
    signIns: 0,
    connections: 0,
    holdsData: false,
  });

  it("decides from what the target holds", () => {
    const base = { source: counts, host: "b" };
    // Nothing there: the plain restore, which replaces nothing.
    assert.deepEqual(
      gatewayReplacement({ ...base, started: false, target: empty }),
      { replace: false },
    );
    assert.deepEqual(
      gatewayReplacement({ ...base, started: true, target: empty }),
      { replace: false },
    );
    // Somebody's data, whether or not a restore was recorded as started.
    const theirs = inventory({ signIns: 7 });
    for (const started of [false, true]) {
      const v = gatewayReplacement({ ...base, started, target: theirs });
      assert.ok("refuse" in v);
      assert.deepEqual(Object.keys(v), ["refuse"]);
      assert.ok(v.refuse.includes("replaces none"), v.refuse);
      assert.ok(!v.refuse.includes("--replace"));
    }
    // Data equal to what the source read, with a restore recorded as begun: the move's own.
    assert.deepEqual(
      gatewayReplacement({ ...base, started: true, target: inventory() }),
      { replace: true },
    );
    // The same counts with no restore begun are somebody's.
    assert.ok(
      "refuse" in
        gatewayReplacement({ ...base, started: false, target: inventory() }),
    );
    // What an earlier run read after its own restore is its own, whatever it was.
    const left = { ...counts, signIns: 0 };
    assert.deepEqual(
      gatewayReplacement({
        ...base,
        started: true,
        restored: left,
        target: inventory({ signIns: 0 }),
      }),
      { replace: true },
    );
  });

  /** Fake reads and writes of the gateway's data; `restoreCalls` holds each restore's `replace`. */
  function io(o: {
    target: GatewayInventory;
    refuseRestore?: boolean;
    after?: Partial<GatewayInventory>;
  }) {
    const restoreCalls: boolean[] = [];
    return {
      restoreCalls,
      io: {
        backup: async (spec: HostSpec) => ({
          archive: Buffer.from("x"),
          inventory: spec.id === "a" ? inventory() : o.target,
        }),
        restore: async (
          _s: HostSpec,
          _d: unknown,
          _t: unknown,
          _a: Buffer,
          opts: { replace: boolean },
        ) => {
          restoreCalls.push(opts.replace);
          if (o.refuseRestore) throw new GatewayRestoreRefused("held data");
          return {
            before: o.target,
            after: inventory(o.after),
            health: "healthy",
            tools: "none",
          };
        },
      },
    };
  }
  const spec = (id: string): HostSpec =>
    ({ ...exampleHostSpec(), id }) as HostSpec;
  const sink = () => {
    const calls: string[] = [];
    return {
      calls,
      progress: {
        gateway: (state: "started" | "done" | undefined) =>
          void calls.push(`gateway:${state}`),
        restored: () => void calls.push("restored"),
        volume: () => {},
      },
    };
  };
  const move = (
    fake: ReturnType<typeof io>,
    started: boolean,
    progress: ReturnType<typeof sink>,
    restored?: typeof counts,
  ) =>
    moveGatewayData(
      {
        from: spec("a"),
        to: spec("b"),
        deps: { ssh: {} as never, log: () => {} },
        srcT: {} as never,
        dstT: {} as never,
        started,
        restored,
        progress: progress.progress,
      },
      fake.io as never,
    );

  it("refuses data that is not the move's own before it records or restores anything", async () => {
    const fake = io({ target: inventory({ signIns: 9 }) });
    const p = sink();
    await assert.rejects(move(fake, false, p), MoveRefusal);
    assert.deepEqual(fake.restoreCalls, []);
    assert.deepEqual(p.calls, []);
  });

  it("a restore that is refused does not leave `started` behind, so the next run does not replace", async () => {
    // The target was empty when read, and took data before the restore ran.
    const fake = io({ target: empty, refuseRestore: true });
    const p = sink();
    await assert.rejects(move(fake, false, p), MoveRefusal);
    assert.deepEqual(fake.restoreCalls, [false]);
    assert.deepEqual(p.calls, ["gateway:started", "gateway:undefined"]);
    // The next run finds that data: it is somebody's, so it is refused with no restore at all.
    const next = io({ target: inventory({ signIns: 9 }) });
    const p2 = sink();
    await assert.rejects(move(next, false, p2), MoveRefusal);
    assert.deepEqual(next.restoreCalls, []);
  });

  it("replaces only what an earlier, cut-short run of this move put there", async () => {
    const fake = io({ target: inventory() });
    const p = sink();
    await move(fake, true, p);
    assert.deepEqual(fake.restoreCalls, [true]);
    assert.deepEqual(p.calls, ["gateway:started", "restored", "gateway:done"]);
    // A mismatch after the restore is recorded as what the move left, so the next run may replace it.
    const bad = io({ target: empty, after: { signIns: 0 } });
    const p2 = sink();
    await assert.rejects(move(bad, false, p2), {
      kind: "mismatch",
    });
    assert.deepEqual(p2.calls, ["gateway:started", "restored"]);
    const again = io({ target: inventory({ signIns: 0 }) });
    await move(again, true, sink(), { ...counts, signIns: 0 }).catch(() => {});
    assert.deepEqual(again.restoreCalls, [true]);
  });
});

describe("hq host move: a move is between two machines", () => {
  const server = (id: string): HostSpec =>
    HostSpecSchema.parse({
      ...structuredClone(exampleHostSpec()),
      id,
      namePrefix: id,
    });
  const machine = (id: string): HostSpec =>
    HostSpecSchema.parse({
      id,
      namePrefix: id,
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local" },
      ingress: { provider: "none" },
      dns: { provider: "manual", zones: ["localhost"] },
      access: { provider: "none" },
      image: { namespace: "localhost/hq" },
      secrets: { provider: "orchestrator" },
      state: { backend: "file" },
    });

  it("refuses two hosts that are both this machine: they are one Docker daemon", () => {
    assert.throws(
      () => assertTwoMachines(machine("a"), machine("b")),
      MoveError,
    );
    assert.throws(() => assertTwoMachines(machine("a"), machine("b")), {
      message: /both this machine.*one Docker daemon/,
    });
  });

  it("is refused when the real steps are built, before anything is read", () => {
    assert.throws(
      () =>
        realMoveSteps({
          from: machine("a"),
          to: machine("b"),
          deps: {} as never,
          fleetFlag: undefined,
          withoutDockerData: false,
        }),
      { message: /both this machine/ },
    );
  });

  it("takes this machine to a server, a server to this machine and a server to a server", () => {
    assert.doesNotThrow(() => assertTwoMachines(machine("a"), server("b")));
    assert.doesNotThrow(() => assertTwoMachines(server("a"), machine("b")));
    assert.doesNotThrow(() => assertTwoMachines(server("a"), server("b")));
  });
});

describe("hq host move: a gateway on a tailnet is left behind", () => {
  const tailnet = (id: string): HostSpec =>
    HostSpecSchema.parse({
      id,
      namePrefix: id,
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local" },
      ingress: {
        provider: "tailnet",
        tailnet: { domain: "tail1234.ts.net", tag: "tag:dev-env" },
      },
      dns: { provider: "manual", zones: ["localhost"] },
      access: { provider: "none" },
      image: { namespace: "localhost/hq" },
      secrets: { provider: "orchestrator" },
      state: { backend: "file" },
      gateway: {
        host: `${id}-gateway.tail1234.ts.net`,
        imageTag: "v1.0.0",
        app: { serve: "host" },
      },
    });

  it("says the first host's device stays on the tailnet until a person deletes it, and that everyone signs in again", () => {
    const to = HostSpecSchema.parse({
      ...structuredClone(exampleHostSpec()),
      id: "server",
      namePrefix: "server",
    });
    const text = handoverLines({
      from: tailnet("laptop"),
      to,
      address: undefined,
      hooks: 0,
    }).join("\n");
    assert.ok(
      text.includes(
        "laptop-gateway.tail1234.ts.net stays on your tailnet until you delete it there",
      ),
      text,
    );
    assert.ok(text.includes("everyone signs in again"), text);
  });

  it("says nothing of a device when the first host has none", () => {
    const text = handoverLines({
      from: exampleHostSpec(),
      to: HostSpecSchema.parse({
        ...structuredClone(exampleHostSpec()),
        id: "server",
        namePrefix: "server",
      }),
      address: undefined,
      hooks: 0,
    }).join("\n");
    assert.ok(!text.includes("tailnet until you delete"), text);
  });
});
