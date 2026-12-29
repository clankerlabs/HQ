import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.js";
import { gatewayRefEntriesFor } from "../src/schema/gateway-config.js";
import { appCallbackUrl } from "../src/setup/github-app.js";
import { exampleHostSpec } from "./helpers/specs.js";
import type { GatewayInventory } from "../src/host/gateway-data.js";
import { GatewayRestoreRefused } from "../src/host/gateway-data.js";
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
} from "../src/host/move.js";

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
  root = fs.mkdtempSync(path.join(os.tmpdir(), "hq-move-"));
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
    expect(r.problems).toEqual(["somebody's data"]);
    expect(record().progress.gateway).toBeUndefined();
  });
  it("runs every step in order and ends verified with the handover", async () => {
    const calls: string[] = [];
    const r = await run(fakeSteps(calls));
    expect(r.ok).toBe(true);
    expect(r.state).toBe("verified");
    expect(calls).toEqual([
      "plan",
      "bringTargetUp",
      "freeze",
      "copy",
      "cutOver",
      "verify",
      "handover",
    ]);
    expect(r.handover).toEqual([
      "add the callback",
      "hq login --server https://x",
    ]);
    expect(record().state).toBe("verified");
    expect(renderMove(r)).toContain("what you do now:");
  });

  it("keeps a record of names and digests only, ignored by git", async () => {
    await run(fakeSteps([]));
    const text = fs.readFileSync(recordPath(root, "a", "b"), "utf8");
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(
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
    expect(
      fs.readFileSync(
        path.join(root, ".orchestrator", "move", "..", ".gitignore"),
        "utf8",
      ),
    ).toBe("*\n");
    expect(
      (fs.statSync(recordPath(root, "a", "b")).mode & 0o777).toString(8),
    ).toBe("600");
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
      await expect(run(fakeSteps(first, { die }))).rejects.toThrow(
        `killed at ${die}`,
      );
      expect(record().state).toBe(stateBefore[die]);
      const second: string[] = [];
      const r = await run(fakeSteps(second));
      expect(r.ok).toBe(true);
      expect(r.previous).toBe(stateBefore[die]);
      // Every step before the one that died is NOT called again.
      const done = steps.slice(0, steps.indexOf(die));
      for (const s of done) expect(second).not.toContain(s);
      expect(second).toContain(die);
      expect(record().id).toBe("0123456789ab");
    });
  }

  it("a freeze that died keeps the names it meant to stop, for --unfreeze", async () => {
    await expect(run(fakeSteps([], { die: "freeze" }))).rejects.toThrow();
    expect(record().frozen).toEqual(["gateway", "pod-ada-dev-1"]);
    const calls: string[] = [];
    const r = await run(fakeSteps(calls), { unfreeze: true });
    expect(calls).toEqual(["unfreeze:gateway,pod-ada-dev-1"]);
    expect(r.state).toBe("target_up");
    expect(r.problems).toEqual([]);
    expect(record().frozen).toEqual([]);
  });

  it("plan problems refuse before anything changes", async () => {
    const calls: string[] = [];
    const r = await run(
      fakeSteps(calls, {
        plan: { ...PLAN, problems: ["pod-x is a single container"] },
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual(["pod-x is a single container"]);
    expect(calls).toEqual(["plan"]);
    expect(record().state).toBe("planned");
    expect(r.next[0]).toContain("fix what is listed");
  });

  it("a refusal in a step stays at that state and says how to go back once something is stopped", async () => {
    const r = await run(
      fakeSteps([], {
        refuse: { at: "copy", kind: "mismatch", why: "digest differs" },
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.state).toBe("frozen");
    expect(r.problems).toEqual(["digest differs"]);
    expect(r.next.join("\n")).toContain("--unfreeze");
    // The next run resumes at the copy and finishes.
    const again = await run(fakeSteps([]));
    expect(again.ok).toBe(true);
    expect(again.previous).toBe("frozen");
  });

  it("--dry-run reads the plan and writes nothing", async () => {
    const calls: string[] = [];
    const r = await run(fakeSteps(calls), { dryRun: true });
    expect(calls).toEqual(["plan"]);
    expect(r.state).toBe("planned");
    expect(fs.existsSync(recordPath(root, "a", "b"))).toBe(false);
    expect(r.next[0]).toContain("hq host move --from a --to b");
  });

  it("--unfreeze after the copy starts the source again and the copy is made again", async () => {
    await expect(run(fakeSteps([], { die: "cutOver" }))).rejects.toThrow();
    expect(record().state).toBe("copied");
    const calls: string[] = [];
    const r = await run(fakeSteps(calls), { unfreeze: true });
    expect(r.state).toBe("target_up");
    expect(record().progress.volumes).toEqual({});
    expect(record().progress.gateway).toBe("started");
    // The move can then be run again from the top, and finishes.
    expect((await run(fakeSteps([]))).ok).toBe(true);
  });

  it("--unfreeze names what did not start", async () => {
    await expect(run(fakeSteps([], { die: "copy" }))).rejects.toThrow();
    const r = await run(fakeSteps([], { notStarted: ["gateway"] }), {
      unfreeze: true,
    });
    expect(r.problems[0]).toContain("did not start again on a: gateway");
    expect(record().state).toBe("frozen");
  });

  it("--unfreeze before anything was stopped says so", async () => {
    const r = await run(fakeSteps([]), { unfreeze: true });
    expect(r.problems[0]).toContain("has not stopped anything");
    expect(fs.existsSync(recordPath(root, "a", "b"))).toBe(false);
  });

  it("a verified move reports its handover again, and --unfreeze starts the source with a warning", async () => {
    await run(fakeSteps([]));
    const calls: string[] = [];
    const again = await run(fakeSteps(calls));
    expect(calls).toEqual(["handover"]);
    expect(again.ok).toBe(true);
    const back = await run(fakeSteps([]), { unfreeze: true });
    expect(back.done.join("\n")).toContain("serves the same people");
    expect(back.state).toBe("verified");
  });

  it("refuses the same host, a bad id, and a record that is not this move's", async () => {
    await expect(
      runMove({ root, from: "a", to: "a", steps: fakeSteps([]) }),
    ).rejects.toThrow(MoveError);
    await expect(
      runMove({ root, from: "../a", to: "b", steps: fakeSteps([]) }),
    ).rejects.toThrow("host id");
    fs.mkdirSync(path.dirname(recordPath(root, "a", "b")), { recursive: true });
    fs.writeFileSync(recordPath(root, "a", "b"), "not json");
    await expect(run(fakeSteps([]))).rejects.toThrow("not JSON");
    fs.writeFileSync(
      recordPath(root, "a", "b"),
      JSON.stringify({ version: 1, from: "a", to: "c" }),
    );
    await expect(run(fakeSteps([]))).rejects.toThrow(
      "not the record of this move",
    );
    expect(readRecord(path.join(root, "none"), "a", "b")).toBeUndefined();
  });

  it("refuses to write over a record another run moved", async () => {
    const steps = fakeSteps([]);
    const other = steps.freeze;
    steps.freeze = async (p, r, i) => {
      await other(p, r, i);
      fs.writeFileSync(recordPath(root, "a", "b"), "changed");
    };
    await expect(run(steps)).rejects.toThrow(
      "changed while this run was working",
    );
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
      expect(names).toContain(n);
    // Cloud and ssh credentials belong to the host they open: never copied.
    expect(names.some((n) => /hcloud|hetzner|ssh/i.test(n))).toBe(false);
    expect(carried.every((c) => c.source === c.target)).toBe(true);
    // A target that reads another name for a row is written under ITS name.
    const renamed = HostSpecSchema.parse({
      ...structuredClone(to),
      gateway: { ...to.gateway, connectKeyFrom: "secret:otherConnectKey" },
    });
    const c = secretsToCarry(from, renamed, []).find(
      (x) => x.target === "otherConnectKey",
    );
    expect(c?.source).toBe("gatewayConnectKey");
    // No gateway on the target: nothing of one is carried.
    expect(secretsToCarry(from, { ...to, gateway: undefined }, [])).toEqual([]);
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
    expect(rows).toContain("GATEWAY_IDENTITY_KEY");
    for (const target of [
      withIdentity("beta"),
      withIdentity("alpha"),
      moved({ zone: "next.example", gateway: "api.next.example" }),
    ]) {
      const names = secretsToCarry(source, target, []).flatMap((c) => [
        c.source,
        c.target,
      ]);
      expect(names).not.toContain("gatewayIdentityKey");
      expect(names.some((n) => /identity/i.test(n))).toBe(false);
      // What the target does read still moves.
      expect(names).toContain("gatewayConnectKey");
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
    expect(text).toContain("*.next.example  A  203.0.113.7");
    expect(text).toContain(`add this callback URL to the GitHub App`);
    expect(text).toContain(`${appCallbackUrl(to)}`);
    expect(appCallbackUrl(to)).toMatch(
      /^https:\/\/.+\/auth\/callback\/github$/,
    );
    expect(text).toContain("`hq login --server https://api.next.example`");
    expect(text).toContain("2 incoming hook URL(s)");
    expect(text).toContain(`--from ${from.id} --to next-host --unfreeze --yes`);
    expect(text).toContain("was only stopped");
    // An IPv6 address is a AAAA record.
    expect(
      handoverLines({ from, to, address: "2001:db8::1", hooks: 0 }).join("\n"),
    ).toContain("AAAA  2001:db8::1");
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
    expect(text).not.toContain("callback URL");
    expect(text).not.toContain("DNS record");
    expect(text).not.toContain("(it was");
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
    expect(
      gatewayReplacement({ ...base, started: false, target: empty }),
    ).toEqual({ replace: false });
    expect(
      gatewayReplacement({ ...base, started: true, target: empty }),
    ).toEqual({ replace: false });
    // Somebody's data, whether or not a restore was recorded as started.
    const theirs = inventory({ signIns: 7 });
    for (const started of [false, true]) {
      const v = gatewayReplacement({ ...base, started, target: theirs });
      expect(v).toEqual({ refuse: expect.stringContaining("replaces none") });
      expect((v as { refuse: string }).refuse).not.toContain("--replace");
    }
    // Data equal to what the source read, with a restore recorded as begun: the move's own.
    expect(
      gatewayReplacement({ ...base, started: true, target: inventory() }),
    ).toEqual({ replace: true });
    // The same counts with no restore begun are somebody's.
    expect(
      gatewayReplacement({ ...base, started: false, target: inventory() }),
    ).toHaveProperty("refuse");
    // What an earlier run read after its own restore is its own, whatever it was.
    const left = { ...counts, signIns: 0 };
    expect(
      gatewayReplacement({
        ...base,
        started: true,
        restored: left,
        target: inventory({ signIns: 0 }),
      }),
    ).toEqual({ replace: true });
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
    await expect(move(fake, false, p)).rejects.toBeInstanceOf(MoveRefusal);
    expect(fake.restoreCalls).toEqual([]);
    expect(p.calls).toEqual([]);
  });

  it("a restore that is refused does not leave `started` behind, so the next run does not replace", async () => {
    // The target was empty when read, and took data before the restore ran.
    const fake = io({ target: empty, refuseRestore: true });
    const p = sink();
    await expect(move(fake, false, p)).rejects.toBeInstanceOf(MoveRefusal);
    expect(fake.restoreCalls).toEqual([false]);
    expect(p.calls).toEqual(["gateway:started", "gateway:undefined"]);
    // The next run finds that data: it is somebody's, so it is refused with no restore at all.
    const next = io({ target: inventory({ signIns: 9 }) });
    const p2 = sink();
    await expect(move(next, false, p2)).rejects.toBeInstanceOf(MoveRefusal);
    expect(next.restoreCalls).toEqual([]);
  });

  it("replaces only what an earlier, cut-short run of this move put there", async () => {
    const fake = io({ target: inventory() });
    const p = sink();
    await move(fake, true, p);
    expect(fake.restoreCalls).toEqual([true]);
    expect(p.calls).toEqual(["gateway:started", "restored", "gateway:done"]);
    // A mismatch after the restore is recorded as what the move left, so the next run may replace it.
    const bad = io({ target: empty, after: { signIns: 0 } });
    const p2 = sink();
    await expect(move(bad, false, p2)).rejects.toMatchObject({
      kind: "mismatch",
    });
    expect(p2.calls).toEqual(["gateway:started", "restored"]);
    const again = io({ target: inventory({ signIns: 0 }) });
    await move(again, true, sink(), { ...counts, signIns: 0 }).catch(() => {});
    expect(again.restoreCalls).toEqual([true]);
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
      secrets: { provider: "orchestrator" },
      state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    });

  it("refuses two hosts that are both this machine: they are one Docker daemon", () => {
    expect(() => assertTwoMachines(machine("a"), machine("b"))).toThrow(
      MoveError,
    );
    expect(() => assertTwoMachines(machine("a"), machine("b"))).toThrow(
      /both this machine.*one Docker daemon/,
    );
  });

  it("is refused when the real steps are built, before anything is read", () => {
    expect(() =>
      realMoveSteps({
        from: machine("a"),
        to: machine("b"),
        deps: {} as never,
        fleetFlag: undefined,
        withoutDockerData: false,
      }),
    ).toThrow(/both this machine/);
  });

  it("takes this machine to a server, a server to this machine and a server to a server", () => {
    expect(() => assertTwoMachines(machine("a"), server("b"))).not.toThrow();
    expect(() => assertTwoMachines(server("a"), machine("b"))).not.toThrow();
    expect(() => assertTwoMachines(server("a"), server("b"))).not.toThrow();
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
      secrets: { provider: "orchestrator" },
      state: { provider: "orchestrator", orchestrator: { backend: "file" } },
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
    expect(text).toContain(
      "laptop-gateway.tail1234.ts.net stays on your tailnet until you delete it there",
    );
    expect(text).toContain("everyone signs in again");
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
    expect(text).not.toContain("tailnet until you delete");
  });
});
