import * as yaml from "yaml";
import { allocateSshPorts, FleetSchema } from "../src/schema/fleet.js";
import {
  ledgerFromRecord,
  provisionPod,
  selectPod,
  startedFromRecord,
  type AnyContainerRecord,
} from "../src/container/lifecycle.js";
import { renderMemberRoutes } from "../src/container/routes.js";
import { planPod } from "../src/plan.js";
import type { ResolvedManifest } from "../src/schema/resolved.js";
import { fleetCrossCheck } from "../src/validate.js";
import { acmeHost, memberFile, podRead } from "./helpers/pod-read.js";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  podInputFor,
  podRecordFixture,
} from "./container/helpers.js";

/**
 * Pod scale (stable ssh ports, member-scoped port names, membership
 * modes): what keeps a fleet of twenty repos from renumbering,
 * colliding or running twenty containers per developer.
 */

const repo = (url: string, extra: Record<string, unknown> = {}) => ({
  url,
  ref: "main",
  devcontainer: ".devcontainer/devcontainer.json",
  access: { github: { org: "acme" } },
  ...extra,
});

describe("stable ssh ports (the ledger)", () => {
  const fleet = (...slugs: string[]) => ({
    repos: slugs.map((s) => repo(`https://github.com/${s}`)),
  });

  it("with no ledger it is today's positional default, and that becomes the first ledger", () => {
    const a = allocateSshPorts(fleet("acme/a", "acme/b", "acme/c"));
    expect([...a.ports]).toEqual([
      ["acme/a", 2201],
      ["acme/b", 2202],
      ["acme/c", 2203],
    ]);
    expect(a.ledger).toEqual({
      assigned: { "acme/a": 2201, "acme/b": 2202, "acme/c": 2203 },
      released: [],
    });
  });

  it("inserting a repo mid-file moves nobody; the newcomer takes the lowest free port", () => {
    const first = allocateSshPorts(fleet("acme/a", "acme/b", "acme/c"));
    const next = allocateSshPorts(
      fleet("acme/a", "acme/new", "acme/b", "acme/c"),
      first.ledger,
    );
    expect(next.ports.get("acme/a")).toBe(2201);
    expect(next.ports.get("acme/b")).toBe(2202);
    expect(next.ports.get("acme/c")).toBe(2203);
    expect(next.ports.get("acme/new")).toBe(2204);
    // Reordering moves nobody either.
    const reordered = allocateSshPorts(
      fleet("acme/c", "acme/b", "acme/a"),
      first.ledger,
    );
    expect([...reordered.ports].sort()).toEqual([...first.ports].sort());
  });

  it("a released port is never handed out again: remove + re-add is a NEW port", () => {
    const first = allocateSshPorts(fleet("acme/a", "acme/b", "acme/c"));
    const removed = allocateSshPorts(fleet("acme/a", "acme/c"), first.ledger);
    expect(removed.ledger.released).toEqual([2202]);
    const added = allocateSshPorts(
      fleet("acme/a", "acme/c", "acme/d"),
      removed.ledger,
    );
    expect(added.ports.get("acme/d")).toBe(2204);
    const back = allocateSshPorts(
      fleet("acme/a", "acme/b", "acme/c", "acme/d"),
      added.ledger,
    );
    expect(back.ports.get("acme/b")).toBe(2205);
    expect(back.ledger.released).toEqual([2202]);
  });

  it("`pod.sshPort` still pins, and a pinned port is not allocated to anyone else", () => {
    const first = allocateSshPorts(fleet("acme/a"));
    const f = {
      repos: [
        repo("https://github.com/acme/a"),
        repo("https://github.com/acme/b", { pod: { sshPort: 2202 } }),
        repo("https://github.com/acme/c"),
      ],
    };
    const next = allocateSshPorts(f, first.ledger);
    expect(next.ports.get("acme/a")).toBe(2201);
    expect(next.ports.get("acme/b")).toBe(2202);
    expect(next.ports.get("acme/c")).toBe(2203);
  });

  it("a record an earlier engine wrote is adopted: its members' ports ARE the ledger", () => {
    const record = {
      v: 2,
      kind: "pod",
      pod: {},
      repos: [
        { kind: "container", slug: "acme/b", sshPort: 2207 },
        { kind: "container", slug: "acme/a", sshPort: 2201 },
        { kind: "workspace", slug: "acme/w" },
      ],
    } as unknown as AnyContainerRecord;
    expect(ledgerFromRecord(record)).toEqual({
      assigned: { "acme/b": 2207, "acme/a": 2201 },
      released: [],
    });
    expect(ledgerFromRecord(undefined)).toBeUndefined();
    expect(startedFromRecord(record)).toEqual([]);
    const next = allocateSshPorts(
      fleet("acme/new", "acme/a", "acme/b"),
      ledgerFromRecord(record),
    );
    expect(next.ports.get("acme/a")).toBe(2201);
    expect(next.ports.get("acme/b")).toBe(2207);
    expect(next.ports.get("acme/new")).toBe(2202);
  });

  it("planPod: a repo inserted mid-file changes no existing member's port, given the first plan's ledger", () => {
    const entries = (extra: boolean) => [
      { slug: "acme/a", text: memberFile(3001, "a") },
      ...(extra ? [{ slug: "acme/x", text: memberFile(3009, "x") }] : []),
      { slug: "acme/b", text: memberFile(3002, "b") },
    ];
    const before = planPod(podRead(entries(false)), "alice", acmeHost());
    expect(before.members.map((m) => m.sshPort)).toEqual([2201, 2202]);
    // Without the ledger the insertion would renumber b → 2203.
    const without = planPod(podRead(entries(true)), "alice", acmeHost());
    expect(without.members.map((m) => m.sshPort)).toEqual([2201, 2202, 2203]);
    const after = planPod(podRead(entries(true)), "alice", acmeHost(), {
      sshLedger: before.sshLedger,
    });
    expect(
      Object.fromEntries(after.members.map((m) => [m.slug, m.sshPort])),
    ).toEqual({ "acme/a": 2201, "acme/b": 2202, "acme/x": 2203 });
    expect(after.sshLedger.assigned).toEqual({
      "acme/a": 2201,
      "acme/b": 2202,
      "acme/x": 2203,
    });
  });

  it("provisionPod over a host record: ports come from the record's ledger and the new record carries it", async () => {
    const hostRecord = {
      v: 2,
      kind: "pod",
      project: "dev-alice",
      user: "alice",
      selected: "acme/other",
      repo: { url: "https://github.com/acme/other", slug: "acme/other" },
      pod: {
        sshLedger: {
          assigned: { "acme/hello": 2230, "acme/other": 2210 },
          released: [2201],
        },
      },
      repos: [
        { kind: "container", slug: "acme/hello", sshPort: 2230, hostnames: [] },
        { kind: "container", slug: "acme/other", sshPort: 2210, hostnames: [] },
      ],
    };
    const f = await containerFake({ hostRecord, frontDoor: 2210 });
    const r = await provisionPod(podInputFor(f), f.deps);
    expect(
      Object.fromEntries(r.pod.members.map((m) => [m.slug, m.sshPort])),
    ).toEqual({ "acme/hello": 2230, "acme/other": 2210 });
    const script = findScript(f, "pod-selected=");
    const record = JSON.parse(
      heredocFile(
        script,
        "/opt/factory/containers/dev-alice/container.json.tmp",
      ),
    );
    expect(record.pod.sshLedger).toEqual({
      assigned: { "acme/hello": 2230, "acme/other": 2210 },
      released: [2201],
    });
    const composeEnv = heredocFile(
      script,
      "/opt/factory/containers/dev-alice/hello/compose.env.tmp",
    );
    expect(composeEnv).toContain("FACTORY_SSH_PORT='2230'");
  });

  it("a host with no record keeps the positional ports and records them as the ledger", async () => {
    const f = await containerFake();
    const r = await provisionPod(podInputFor(f), f.deps);
    expect(r.pod.members.map((m) => m.sshPort)).toEqual([2201, 2202]);
    const record = JSON.parse(
      heredocFile(
        findScript(f, "pod-selected="),
        "/opt/factory/containers/dev-alice/container.json.tmp",
      ),
    );
    expect(record.pod.sshLedger).toEqual({
      assigned: { "acme/hello": 2201, "acme/other": 2202 },
      released: [],
    });
  });
});

describe("pod.hostnames.portScope", () => {
  const appFile = (port: number, label: string) =>
    memberFile(
      port,
      label,
      {
        forwardPorts: [port, port + 1],
        portsAttributes: {
          [String(port)]: { label },
          [String(port + 1)]: { label: "app" },
        },
      },
      {
        ports: {
          [label]: { public: true, default: true, auth: "none" },
          app: { public: true, auth: "none" },
        },
      },
    );
  const entries = () => [
    { slug: "acme/one", text: appFile(3000, "one") },
    { slug: "acme/two", text: appFile(3100, "two") },
  ];

  it("shared (the default) refuses two members declaring the same public port name", () => {
    const warnings: string[] = [];
    const errors = fleetCrossCheck(podRead(entries()), warnings);
    expect(errors.join("\n")).toContain(
      "public port name `app` is also acme/one's",
    );
  });

  it("member scope accepts it, with `{repo}` in the port template giving distinct hostnames", () => {
    const read = podRead(entries(), {
      pod: {
        hostnames: {
          default: "dev-{user}.{zone}",
          port: "{port}-{repo}-dev-{user}.{zone}",
          portScope: "member",
        },
      },
    });
    expect(fleetCrossCheck(read, [])).toEqual([]);
    const plan = planPod(read, "alice", acmeHost());
    expect(plan.portScope).toBe("member");
    expect(plan.members.map((m) => m.plan.portHostnames.app)).toEqual([
      "app-one-dev-alice.acme.example",
      "app-two-dev-alice.acme.example",
    ]);
    expect(plan.hostnames).toEqual(
      expect.arrayContaining([
        "dev-alice.acme.example",
        "app-one-dev-alice.acme.example",
        "app-two-dev-alice.acme.example",
      ]),
    );
    // The union is published once: no name twice.
    expect(new Set(plan.hostnames).size).toBe(plan.hostnames.length);
  });

  it("member scope without `{repo}` in the template still refuses a colliding hostname", () => {
    const read = podRead(entries(), {
      pod: {
        hostnames: {
          default: "dev-{user}.{zone}",
          port: "{port}-dev-{user}.{zone}",
          portScope: "member",
        },
      },
    });
    const errors = fleetCrossCheck(read, []).join("\n");
    expect(errors).toContain("renders to `app-dev-user.acme.example`");
  });

  it("the member's routes are named per member, the apex stays the selected member's, and shared names are unchanged", () => {
    const memberRead = podRead(entries(), {
      pod: {
        default: "acme/one",
        hostnames: {
          default: "dev-{user}.{zone}",
          port: "{port}-{repo}-dev-{user}.{zone}",
          portScope: "member",
        },
      },
    });
    const pod = planPod(memberRead, "alice", acmeHost(), { entry: "acme/two" });
    const input = pod.members.map((m) => ({
      member: m,
      manifest: (
        memberRead.repos.find((r) => r.slug === m.slug)!
          .devcontainer as unknown as { manifest: ResolvedManifest }
      ).manifest,
    }));
    const text = renderMemberRoutes(
      pod,
      input[1]!.member,
      input[1]!.manifest,
      input,
      { gated: false },
    );
    const doc = yaml.parse(text) as {
      http: { routers: Record<string, { rule: string }> };
    };
    expect(Object.keys(doc.http.routers).sort()).toEqual([
      "dev-alice",
      "dev-alice-one--app",
      "dev-alice-two--app",
    ]);
    expect(doc.http.routers["dev-alice"]!.rule).toContain(
      "dev-alice.acme.example",
    );

    // Shared scope keeps the legacy router names.
    const shared = podRead([
      { slug: "acme/one", text: memberFile(3000, "one", {}, {}) },
    ]);
    const sp = planPod(shared, "alice", acmeHost());
    expect(sp.portScope).toBeUndefined();
  });

  it("the schema allows `{repo}` in the port template only in member scope, never in the apex", () => {
    const base = {
      version: 1,
      host: "./hosts/h.yml",
      repos: [repo("https://github.com/acme/a")],
    };
    const parse = (hostnames: Record<string, unknown>) =>
      FleetSchema.safeParse({ ...base, pod: { hostnames } });
    const port = "{port}-{repo}-dev-{user}.{zone}";
    const shared = parse({ port });
    expect(shared.success).toBe(false);
    expect(JSON.stringify(shared.error?.issues)).toContain("portScope");
    expect(parse({ port, portScope: "member" }).success).toBe(true);
    const apex = parse({
      default: "{repo}-dev-{user}.{zone}",
      portScope: "member",
    });
    expect(apex.success).toBe(false);
    expect(parse({ portScope: "nope" }).success).toBe(false);
  });
});

describe("membership modes, maxMembers, enforceBudget", () => {
  const twenty = (start: (i: number) => "auto" | "on-demand" | "clone") =>
    Array.from({ length: 20 }, (_, i) => ({
      slug: `acme/r${String(i).padStart(2, "0")}`,
      text: memberFile(3000 + i * 10, `app${i}`, {}, {}),
      start: start(i),
    }));

  it("a 20-entry fleet plans only the always-on containers; the rest are clones until started", () => {
    const read = podRead(
      twenty((i) => (i < 3 ? "auto" : i < 10 ? "on-demand" : "clone")),
    );
    const plan = planPod(read, "alice", acmeHost());
    expect(plan.members.map((m) => m.slug)).toEqual([
      "acme/r00",
      "acme/r01",
      "acme/r02",
    ]);
    expect(plan.onDemand).toHaveLength(7);
    // 7 unstarted on-demand + 10 clones = 17 clones in the pod.
    expect(plan.workspaces).toHaveLength(17);
    expect(plan.started).toBeUndefined();
    // Ports: allocated for every container candidate (clones have none).
    expect(plan.sshLedger.assigned["acme/r09"]).toBe(2210);
    expect(plan.sshLedger.assigned["acme/r10"]).toBeUndefined();
    // Only the running containers' volumes and names are the pod's.
    expect(plan.volumes).toEqual(
      expect.arrayContaining(["r00-repo-data", "r02-repo-data"]),
    );
    expect(plan.volumes).not.toContain("r03-repo-data");
    expect(fleetCrossCheck(read, [])).toEqual([]);
  });

  it("starting an on-demand member (--entry, or the host's `started`) runs only it", () => {
    const read = podRead(
      twenty((i) => (i < 2 ? "auto" : i < 5 ? "on-demand" : "clone")),
    );
    const sel = planPod(read, "alice", acmeHost(), { entry: "acme/r03" });
    expect(sel.members.map((m) => m.slug)).toEqual([
      "acme/r00",
      "acme/r01",
      "acme/r03",
    ]);
    expect(sel.started).toEqual(["acme/r03"]);
    expect(sel.selected).toBe("acme/r03");
    expect(sel.onDemand!.map((m) => m.slug)).toEqual(["acme/r02", "acme/r04"]);
    const kept = planPod(read, "alice", acmeHost(), {
      started: ["acme/r04"],
    });
    expect(kept.members.map((m) => m.slug)).toEqual([
      "acme/r00",
      "acme/r01",
      "acme/r04",
    ]);
    // A clone is never started, `--entry` or not.
    const clone = planPod(read, "alice", acmeHost(), { entry: "acme/r10" });
    expect(clone.members).toHaveLength(2);
  });

  it("`start: clone` never reads the dev-container file and an on-demand member needs one", () => {
    const base = {
      version: 1,
      host: "./hosts/h.yml",
    };
    const ok = FleetSchema.safeParse({
      ...base,
      pod: {},
      repos: [
        repo("https://github.com/acme/a"),
        repo("https://github.com/acme/b", { pod: { start: "on-demand" } }),
        repo("https://github.com/acme/c", { pod: { start: "clone" } }),
      ],
    });
    expect(ok.success).toBe(true);
    const ws = FleetSchema.safeParse({
      ...base,
      pod: {},
      repos: [
        repo("https://github.com/acme/a"),
        repo("https://github.com/acme/b", {
          devcontainer: false,
          pod: { start: "on-demand" },
        }),
      ],
    });
    expect(ws.success).toBe(false);
    expect(JSON.stringify(ws.error?.issues)).toContain("workspace clone");
    const noPod = FleetSchema.safeParse({
      ...base,
      repos: [repo("https://github.com/acme/a", { pod: { start: "clone" } })],
    });
    expect(noPod.success).toBe(false);
    const dflt = FleetSchema.safeParse({
      ...base,
      pod: { default: "acme/b" },
      repos: [
        repo("https://github.com/acme/a"),
        repo("https://github.com/acme/b", { pod: { start: "on-demand" } }),
      ],
    });
    expect(dflt.success).toBe(false);
    expect(JSON.stringify(dflt.error?.issues)).toContain("always-on");
  });

  it("maxMembers refuses, naming the entries that always run; on-demand and clone entries do not count", () => {
    const repos = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        repo(`https://github.com/acme/r${i}`),
      );
    const over = FleetSchema.safeParse({
      version: 1,
      host: "./hosts/h.yml",
      pod: { maxMembers: 2 },
      repos: repos(3),
    });
    expect(over.success).toBe(false);
    expect(JSON.stringify(over.error?.issues)).toContain(
      "acme/r0, acme/r1, acme/r2",
    );
    const fine = FleetSchema.safeParse({
      version: 1,
      host: "./hosts/h.yml",
      pod: { maxMembers: 2 },
      repos: [
        repo("https://github.com/acme/a"),
        repo("https://github.com/acme/b"),
        repo("https://github.com/acme/c", { pod: { start: "on-demand" } }),
        repo("https://github.com/acme/d", { pod: { start: "clone" } }),
      ],
    });
    expect(fine.success).toBe(true);

    // At plan time the RUNNING set is checked too (a started on-demand member counts).
    const read = podRead(
      [
        { slug: "acme/a", text: memberFile(3000, "a") },
        { slug: "acme/b", text: memberFile(3010, "b") },
        { slug: "acme/c", text: memberFile(3020, "c"), start: "on-demand" },
      ],
      { pod: { maxMembers: 2 } },
    );
    expect(() => planPod(read, "alice", acmeHost())).not.toThrow();
    expect(() =>
      planPod(read, "alice", acmeHost(), { entry: "acme/c" }),
    ).toThrow(
      "`pod.maxMembers: 2` but 3 containers would run [acme/a, acme/b, acme/c]",
    );
  });

  it("enforceBudget turns the summed hostRequirements warning into a refusal", () => {
    const heavy = (port: number, label: string) =>
      memberFile(port, label, { hostRequirements: { cpus: 2 } });
    const entries = [
      { slug: "acme/a", text: heavy(3000, "a") },
      { slug: "acme/b", text: heavy(3010, "b") },
    ];
    const warned: string[] = [];
    expect(fleetCrossCheck(podRead(entries), warned)).toEqual([]);
    expect(warned.join("\n")).toContain("together ask for 4 vCPU");

    const refused = fleetCrossCheck(
      podRead(entries, { pod: { enforceBudget: true } }),
      [],
    );
    expect(refused.join("\n")).toContain("`pod.enforceBudget` is on");
    expect(() =>
      planPod(
        podRead(entries, { pod: { enforceBudget: true } }),
        "alice",
        acmeHost(),
      ),
    ).toThrow("`pod.enforceBudget` is on");

    // An unstarted on-demand member adds nothing to the budget.
    const lazy = [entries[0]!, { ...entries[1]!, start: "on-demand" as const }];
    expect(
      fleetCrossCheck(podRead(lazy, { pod: { enforceBudget: true } }), []),
    ).toEqual([]);
  });

  describe("on the host", () => {
    const entries = () => {
      const e = defaultPodEntries();
      return e.map((x) =>
        x.slug === "acme/hello" ? { ...x, start: "on-demand" as const } : x,
      );
    };
    const services = (script: string) =>
      Object.keys(
        (
          yaml.parse(
            heredocFile(
              script,
              "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml.tmp",
            ),
          ) as { services: Record<string, unknown> }
        ).services,
      ).sort();

    it("provision runs only the always-on members; the unstarted one is a clone row in the record", async () => {
      const f = await containerFake();
      const r = await provisionPod(
        podInputFor(f, { entries: entries() }),
        f.deps,
      );
      expect(r.pod.members.map((m) => m.slug)).toEqual(["acme/other"]);
      const script = findScript(f, "pod-selected=");
      expect(services(script)).toEqual(["net", "other"]);
      const record = JSON.parse(
        heredocFile(
          script,
          "/opt/factory/containers/dev-alice/container.json.tmp",
        ),
      ) as {
        pod: { started?: string[] };
        repos: { slug: string; kind: string }[];
      };
      expect(record.pod.started).toBeUndefined();
      expect(record.repos.map((x) => `${x.slug}:${x.kind}`).sort()).toEqual([
        "acme/hello:workspace",
        "acme/notes:workspace",
        "acme/other:container",
      ]);
    });

    it("provision --entry starts that one member and the record keeps it started; a later provision does not stop it", async () => {
      const f = await containerFake({ frontDoor: 2201 });
      const r = await provisionPod(
        podInputFor(f, { entries: entries(), entry: "acme/hello" }),
        f.deps,
      );
      expect(r.pod.members.map((m) => m.slug)).toEqual([
        "acme/hello",
        "acme/other",
      ]);
      const script = findScript(f, "pod-selected=");
      expect(services(script)).toEqual([
        "hello",
        "hello-redis",
        "hello-redis-rest",
        "net",
        "other",
      ]);
      const record = JSON.parse(
        heredocFile(
          script,
          "/opt/factory/containers/dev-alice/container.json.tmp",
        ),
      ) as { pod: { started?: string[] } };
      expect(record.pod.started).toEqual(["acme/hello"]);

      // The host holds that record; a provision WITHOUT --entry keeps hello running.
      const again = await containerFake({
        hostRecord: {
          ...record,
          v: 2,
          kind: "pod",
          repos: [
            {
              kind: "container",
              slug: "acme/hello",
              sshPort: 2201,
              hostnames: [],
            },
            {
              kind: "container",
              slug: "acme/other",
              sshPort: 2202,
              hostnames: [],
            },
          ],
        },
      });
      const r2 = await provisionPod(
        podInputFor(again, { entries: entries() }),
        again.deps,
      );
      expect(r2.pod.members.map((m) => m.slug)).toEqual([
        "acme/hello",
        "acme/other",
      ]);
    });

    it("select of an unstarted on-demand member starts only it, unattended: no running container is recreated", async () => {
      const f = await containerFake({
        frontDoor: 2201,
        hostRecord: await podRecordFixture({ entries: entries() }),
      });
      const r = await selectPod(
        podInputFor(f, { entries: entries(), entry: "acme/hello" }),
        f.deps,
      );
      expect(r.member.plan.slug).toBe("acme/hello");
      expect(r.pod.selected).toBe("acme/hello");
      const script = findScript(f, "pod-selected=");
      expect(script).toContain("--no-recreate");
      expect(script).not.toContain("--force-recreate --no-deps 'other'");
      // The start's intent is in the same record write that starts it, before compose starts it.
      const written = JSON.parse(
        heredocFile(
          script,
          "/opt/factory/containers/dev-alice/container.json.tmp",
        ),
      ) as { pod: { started?: string[]; starting?: { slug: string } } };
      expect(written.pod.started).toEqual(["acme/hello"]);
      expect(written.pod.starting).toMatchObject({
        slug: "acme/hello",
        previous: "acme/other",
      });
      expect(script.indexOf("container.json.tmp' <<")).toBeLessThan(
        script.indexOf("up -d --no-recreate"),
      );
      // The applier in `net` was NOT used to start a container.
      expect(
        f.sshScripts.some((s) => s.script.includes("factory-pod-select")),
      ).toBe(false);
    });

    it("an on-demand member that does not come up is dropped from `started` and the name goes back to the last good member", async () => {
      const f = await containerFake({
        // the front door answers another port than hello's: verifySelect fails
        frontDoor: 9999,
        hostRecord: {
          v: 2,
          kind: "pod",
          project: "dev-alice",
          selected: "acme/other",
          pod: {},
          repos: [
            {
              kind: "container",
              slug: "acme/other",
              sshPort: 2202,
              hostnames: [],
            },
          ],
        },
        // The host's answer to the revert: the start's intent was there, the name moved back.
        sshHook: (script) =>
          script.includes("del(.pod.starting)") &&
          script.includes(".pod.started")
            ? "pod-start=reverted\npod-start-reselect=acme/other\n"
            : undefined,
      });
      await expect(
        selectPod(
          podInputFor(f, { entries: entries(), entry: "acme/hello" }),
          f.deps,
        ),
      ).rejects.toThrow();
      const scripts = f.sshScripts.map((x) => x.script);
      // 1. ONE record edit under the pod lock: out of `pod.started`, the intent dropped, the name back
      const revert = scripts.findIndex(
        (x) =>
          x.includes("flock -w 600 9") &&
          x.includes(".pod.started") &&
          x.includes("del(.pod.starting)") &&
          x.includes("'acme/hello'"),
      );
      expect(revert).toBeGreaterThanOrEqual(0);
      expect(scripts[revert]).toContain(
        "cat '/opt/factory/containers/dev-alice/container.json.tmp.start' > '/opt/factory/containers/dev-alice/container.json'",
      );
      // 2. then the applier in net loads the routes and the front door of the member the record names again
      const back = scripts.findIndex(
        (x) => x.includes("factory-pod-select") && x.includes("'acme/other'"),
      );
      expect(back).toBeGreaterThan(revert);
      expect(f.logs.join("\n")).toContain(
        "acme/hello did not come up — the pod's name is back on acme/other",
      );
      expect(f.logs.join("\n")).toContain(
        "select: acme/hello is no longer recorded as started",
      );
    });

    it("a member that comes up is never dropped from `started`", async () => {
      // The pod exists (select on a pod with no record is refused).
      const f = await containerFake({
        frontDoor: 2201,
        hostRecord: await podRecordFixture({ entries: entries() }),
      });
      await selectPod(
        podInputFor(f, { entries: entries(), entry: "acme/hello" }),
        f.deps,
      );
      expect(f.sshScripts.some((x) => x.script.includes(".pod.started"))).toBe(
        false,
      );
    });
  });
});
