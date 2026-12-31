import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { selectPod } from "../../src/container/pod-select.ts";
import { type PodRecord } from "../../src/container/pod-record.ts";
import {
  containerFake,
  defaultPodEntries,
  fakeDigest,
  heredocFile,
  podInputFor,
  podRecordFixture,
} from "./helpers.ts";

/**
 * Starting an on-demand member (`select` of a member the pod does not run yet) is a machine
 * (pod-member-start-lifecycle.ts): the record says `starting` from the write that starts it until
 * the member is verified (promoted) or reverted. A run that dies in between leaves the intent in
 * the record, and the next verb finishes it before its own work. The host here is stateful: the
 * record moves as the scripts would move it, and a record edit under the pod's flock is RUN (bash
 * and jq) against a copy of the record.
 */
const haveTools = ["bash", "jq", "flock"].every(
  (t) => spawnSync("sh", ["-c", `command -v ${t}`]).status === 0,
);
const maybe = haveTools ? describe : describe.skip;

const ROOT = "/opt/factory";
const RECORD = `${ROOT}/containers/dev-alice/container.json`;

const entries = () =>
  defaultPodEntries().map((x) =>
    x.slug === "acme/hello" ? { ...x, start: "on-demand" as const } : x,
  );

type Rec = PodRecord & { pod: PodRecord["pod"] & { starting?: unknown } };

interface Host {
  record: Rec;
  /** Every ssh script throws once set: the runner was killed. */
  dead: boolean;
  /** The port the front door chain answers (`:22` REDIRECT). */
  frontDoor: () => number;
  /** Set to kill the runner right after the provision script wrote the record. */
  killAfterProvision: boolean;
}

function select(record: Rec, slug: string): void {
  const m = record.repos.find((r) => r.kind === "container" && r.slug === slug);
  if (!m || m.kind !== "container") return;
  record.selected = slug;
  record.repo = { url: m.url, slug: m.slug, name: m.name };
  record.pod.frontDoor = { port: 22, target: m.sshPort };
}

function hook(host: Host, tmp: string) {
  return (script: string): string | undefined => {
    if (host.dead) throw new Error("the runner was killed");
    if (script.includes("pod-record-begin") && !script.includes("pod-teardown"))
      return `pod-record-begin\n${JSON.stringify(host.record, null, 2)}\npod-record-end\npod-record-digest=${fakeDigest(host.record)}\npod-egress-slot=0\npod-count=0\ndisk-free-gib=500\n`;
    if (script.includes("pod-selected=")) {
      // The provision: the record it stages, with the selection it stamps (the entry first, else the old one).
      const next = JSON.parse(heredocFile(script, `${RECORD}.tmp`)) as Rec;
      const first = /^for cand in '([^']*)'/m.exec(script)?.[1];
      const previous = host.record.selected;
      next.selected = previous;
      select(next, previous);
      if (first) select(next, first);
      host.record = next;
      if (host.killAfterProvision) host.dead = true;
      return `pod-selected=${host.record.selected}\n`;
    }
    if (script.includes("factory-pod-select")) {
      const slug = /factory-pod-select '([^']+)'/.exec(script)?.[1];
      if (slug) select(host.record, slug);
      return "selected\nselect-rc=0\n";
    }
    if (script.includes("iptables -t nat -S FACTORY_FRONT"))
      return `-N FACTORY_FRONT\n-A FACTORY_FRONT -p tcp -m tcp -j REDIRECT --to-ports ${host.frontDoor()}\n`;
    // A record edit under the pod's flock: run it for real against the record.
    if (
      script.includes(RECORD) &&
      script.includes("flock") &&
      !script.includes("docker")
    ) {
      const file = path.join(tmp, "containers", "dev-alice", "container.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(host.record, null, 2)}\n`);
      const r = spawnSync("bash", ["-c", script.split(ROOT).join(tmp)], {
        encoding: "utf8",
      });
      if (r.status !== 0) throw new Error(`record edit failed: ${r.stderr}`);
      host.record = JSON.parse(fs.readFileSync(file, "utf8")) as Rec;
      return r.stdout;
    }
    return undefined;
  };
}

async function podHost(o: Partial<Host> = {}) {
  const tmp = tempDir("pod-member-start-");
  const host: Host = {
    record: (await podRecordFixture({ entries: entries() })) as Rec,
    dead: false,
    frontDoor: () => 2202,
    killAfterProvision: false,
    ...o,
  };
  const f = await containerFake({ sshHook: hook(host, tmp) });
  return { host, f, tmp };
}

const started = (r: Rec) => r.pod.started ?? [];

maybe("an on-demand member's start is finished by the next verb", () => {
  const tmps: string[] = [];
  afterEach(() => {
    for (const t of tmps.splice(0))
      fs.rmSync(t, { recursive: true, force: true });
  });

  it("before anything: the fixture pod runs acme/other and acme/hello is not started", async () => {
    const { host, tmp } = await podHost();
    tmps.push(tmp);
    assert.equal(host.record.selected, "acme/other");
    assert.deepEqual(started(host.record), []);
  });

  it("a start killed before verify is reverted by the next select: the member leaves `started` and the name stays on the last good one", async () => {
    const { host, f, tmp } = await podHost({ killAfterProvision: true });
    tmps.push(tmp);
    await assert.rejects(
      selectPod(
        podInputFor(f, { entries: entries(), entry: "acme/hello" }),
        f.deps,
      ),
    );
    // What the dead run left: the member recorded as started, the name on it.
    assert.deepEqual(started(host.record), ["acme/hello"]);
    assert.equal(host.record.selected, "acme/hello");

    // The next run: hello never came up (the front door can only reach acme/other).
    host.dead = false;
    host.killAfterProvision = false;
    host.frontDoor = () => 2202;
    const r = await selectPod(
      podInputFor(f, { entries: entries(), entry: "acme/other" }),
      f.deps,
    );
    assert.equal(r.member.plan.slug, "acme/other");
    assert.deepEqual(started(host.record), []);
    assert.equal(host.record.pod.starting, undefined);
    assert.equal(host.record.selected, "acme/other");
    assert.equal(host.record.pod.frontDoor.target, 2202);
  });

  it("a start killed before verify is promoted by the next verb when the member is up", async () => {
    const { host, f, tmp } = await podHost({ killAfterProvision: true });
    tmps.push(tmp);
    await assert.rejects(
      selectPod(
        podInputFor(f, { entries: entries(), entry: "acme/hello" }),
        f.deps,
      ),
    );
    host.dead = false;
    host.killAfterProvision = false;
    host.frontDoor = () => host.record.pod.frontDoor.target;
    const r = await selectPod(
      podInputFor(f, { entries: entries(), entry: "acme/hello" }),
      f.deps,
    );
    assert.equal(r.member.plan.slug, "acme/hello");
    assert.deepEqual(started(host.record), ["acme/hello"]);
    assert.equal(host.record.pod.starting, undefined);
    assert.equal(host.record.selected, "acme/hello");
  });

  it("a start whose revert could not be written is finished by the next provision", async () => {
    // The start fails verify (the front door never reaches hello) and the runner dies
    // before the revert is written.
    const { host, f, tmp } = await podHost();
    tmps.push(tmp);
    host.frontDoor = () => {
      if (host.record.selected === "acme/hello") {
        host.dead = true;
        throw new Error("the runner was killed");
      }
      return 2202;
    };
    await assert.rejects(
      selectPod(
        podInputFor(f, { entries: entries(), entry: "acme/hello" }),
        f.deps,
      ),
    );
    assert.deepEqual(started(host.record), ["acme/hello"]);

    host.dead = false;
    host.frontDoor = () => 2202;
    await provisionPod(podInputFor(f, { entries: entries() }), f.deps);
    assert.deepEqual(started(host.record), []);
    assert.equal(host.record.pod.starting, undefined);
    assert.equal(host.record.selected, "acme/other");
    assert.deepEqual(
      host.record.repos.map((x) => `${x.slug}:${x.kind}`).sort(),
      ["acme/hello:workspace", "acme/notes:workspace", "acme/other:container"],
    );
  });

  it("a member that starts normally is promoted in one record edit and leaves no intent", async () => {
    const { host, f, tmp } = await podHost();
    tmps.push(tmp);
    host.frontDoor = () => host.record.pod.frontDoor.target;
    const r = await selectPod(
      podInputFor(f, { entries: entries(), entry: "acme/hello" }),
      f.deps,
    );
    assert.equal(r.pod.selected, "acme/hello");
    assert.deepEqual(started(host.record), ["acme/hello"]);
    assert.equal(host.record.pod.starting, undefined);
    assert.ok(
      f.logs
        .join("\n")
        .includes(
          "select: acme/hello is on-demand and not running — starting it (no other container is recreated)",
        ),
    );
  });

  it("a member that does not come up is reverted in ONE record edit: out of `started`, the name back, then the applier", async () => {
    const { host, f, tmp } = await podHost();
    tmps.push(tmp);
    host.frontDoor = () => 2202;
    await assert.rejects(
      selectPod(
        podInputFor(f, { entries: entries(), entry: "acme/hello" }),
        f.deps,
      ),
    );
    assert.deepEqual(started(host.record), []);
    assert.equal(host.record.pod.starting, undefined);
    assert.equal(host.record.selected, "acme/other");
    const scripts = f.sshScripts.map((x) => x.script);
    const edit = scripts.findIndex(
      (x) => x.includes(".pod.starting") && x.includes("del(.pod.starting)"),
    );
    const back = scripts.findIndex(
      (x) => x.includes("factory-pod-select") && x.includes("'acme/other'"),
    );
    assert.ok(edit >= 0);
    assert.ok(back > edit);
    assert.ok(
      f.logs
        .join("\n")
        .includes(
          "acme/hello did not come up — the pod's name is back on acme/other",
        ),
    );
    assert.ok(
      f.logs
        .join("\n")
        .includes("select: acme/hello is no longer recorded as started"),
    );
  });
});

maybe("the cron and a start in flight", () => {
  const tmps: string[] = [];
  afterEach(() => {
    for (const t of tmps.splice(0))
      fs.rmSync(t, { recursive: true, force: true });
  });

  const inFlight = async (at: string) => {
    const { host, f, tmp } = await podHost();
    tmps.push(tmp);
    host.frontDoor = () => host.record.pod.frontDoor.target;
    // A select's start wrote its record (now - 2026-09-16T00:00:00Z in the fake).
    host.record = (await podRecordFixture(
      { entries: entries(), entry: "acme/hello" },
      (r) => {
        r.pod.started = ["acme/hello"];
        (r.pod as { starting?: object }).starting = {
          slug: "acme/hello",
          previous: "acme/other",
          at,
        };
      },
    )) as Rec;
    return { host, f };
  };

  it("leaves a start younger than a run alone and carries its intent in the record it writes", async () => {
    const { host, f } = await inFlight("2026-09-15T23:50:00Z");
    await provisionPod(podInputFor(f, { entries: entries() }), f.deps, {
      unattended: true,
    });
    assert.deepEqual(host.record.pod.starting, {
      slug: "acme/hello",
      previous: "acme/other",
      at: "2026-09-15T23:50:00Z",
    });
    assert.deepEqual(started(host.record), ["acme/hello"]);
  });

  it("finishes a start older than any run could be", async () => {
    const { host, f } = await inFlight("2026-09-15T20:00:00Z");
    await provisionPod(podInputFor(f, { entries: entries() }), f.deps, {
      unattended: true,
    });
    assert.equal(host.record.pod.starting, undefined);
    assert.deepEqual(started(host.record), ["acme/hello"]);
  });
});
