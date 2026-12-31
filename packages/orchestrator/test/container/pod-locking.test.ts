import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { PodGoneError } from "../../src/container/pod-state.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { selectPod } from "../../src/container/pod-select.ts";
import { syncPod } from "../../src/container/pod-sync.ts";
import { teardownPod } from "../../src/container/pod-teardown.ts";
import { STDIN_DRAINING_DOCKER } from "../helpers/docker-stub.ts";
import {
  containerFake,
  defaultPodEntries,
  fakeDigest,
  findScript,
  heredocFile,
  podInputFor,
  podRecordFixture,
} from "./helpers.ts";

/**
 * A pod's record is read where it is applied. The flock is
 * held by the host's script, so a verb plans from a read it makes BEFORE the script; the script
 * checks, under the flock, that the record is still the one that was read and answers
 * `pod-guard=changed` (touching nothing) when it is not. The engine then reads and plans again.
 * A pod a teardown or purge removed meanwhile is never rebuilt by the cron.
 */

const LEDGER = {
  assigned: { "acme/hello": 2210, "acme/other": 2211 },
  released: [],
};

const withLedger = (r: {
  pod: { sshLedger?: unknown };
  repos: { kind: string; slug: string; sshPort?: number }[];
}) => {
  r.pod.sshLedger = LEDGER;
  for (const m of r.repos)
    if (m.kind === "container")
      m.sshPort = LEDGER.assigned[m.slug as keyof typeof LEDGER.assigned];
};

const provisionScripts = (f: { sshScripts: { script: string }[] }) =>
  f.sshScripts.map((s) => s.script).filter((s) => s.includes("pod-selected="));

describe("provision plans from the record the host holds under the flock", () => {
  it("a record that moved between the read and the flock is read AGAIN: the second script is planned from the new ledger", async () => {
    const first = await podRecordFixture();
    const moved = await podRecordFixture({}, withLedger);
    const opts: Parameters<typeof containerFake>[0] = {
      hostRecord: first,
      frontDoor: 2211,
      sshHook: (script) => {
        if (!script.includes("pod-selected=")) return undefined;
        if (opts!.hostRecord === first) {
          // Another verb (a fleet-sync adding a member) wrote the record first.
          opts!.hostRecord = moved;
          return "pod-guard=changed\n";
        }
        return undefined;
      },
    };
    const f = await containerFake(opts);
    const r = await provisionPod(podInputFor(f), f.deps);

    const scripts = provisionScripts(f);
    assert.equal(scripts.length, 2);
    // The first script carried the digest it was planned against; the second, the new one's.
    assert.ok(scripts[0]?.includes(`'${fakeDigest(first)}'`));
    assert.ok(scripts[1]?.includes(`'${fakeDigest(moved)}'`));
    const record = JSON.parse(
      heredocFile(
        scripts[1]!,
        "/opt/factory/containers/dev-alice/container.json.tmp",
      ),
    ) as { repos: { slug: string; sshPort?: number }[] };
    assert.deepEqual(
      record.repos.filter((x) => x.slug === "acme/hello").map((x) => x.sshPort),
      [2210],
    );
    assert.equal(
      r.pod.members.find((m) => m.slug === "acme/hello")?.sshPort,
      2210,
    );
  });

  it("gives up after a bounded number of changed answers instead of looping", async () => {
    const f = await containerFake({
      hostRecord: await podRecordFixture(),
      sshHook: (script) =>
        script.includes("pod-selected=") ? "pod-guard=changed\n" : undefined,
    });
    await assert.rejects(provisionPod(podInputFor(f), f.deps), {
      message: /kept changing while it was provisioned/,
    });
    assert.ok(provisionScripts(f).length <= 4);
  });

  it("the guard, executed: a record that is not the one expected stops the script before anything is staged", async () => {
    const f = await containerFake();
    await provisionPod(podInputFor(f), f.deps);
    const script = findScript(f, "pod-selected=");
    assert.ok(script.includes("'absent'"), script);

    const dir = tempDir("pod-guard-");
    try {
      const root = path.join(dir, "opt");
      const live = path.join(root, "factory", "containers", "dev-alice");
      fs.mkdirSync(live, { recursive: true });
      fs.mkdirSync(path.join(root, "factory", "dynamic"), { recursive: true });
      // A pod appeared since the read (expected `absent`).
      fs.writeFileSync(
        path.join(live, "container.json"),
        JSON.stringify({ v: 2, kind: "pod", repos: [] }),
      );
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "docker"), STDIN_DRAINING_DOCKER, {
        mode: 0o755,
      });
      const before = fs.readdirSync(live).sort();
      const r = spawnSync(
        "bash",
        ["-c", script.replaceAll("/opt/factory", `${root}/factory`)],
        {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        },
      );
      assert.equal(r.status, 0);
      assert.ok(r.stdout.includes("pod-guard=changed"), r.stdout);
      assert.ok(!r.stdout.includes("pod-selected="), r.stdout);
      assert.deepEqual(fs.readdirSync(live).sort(), before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the cron never rebuilds a pod a teardown or purge removed", () => {
  it("unattended provision of a pod whose record is gone is PodGoneError, and no script writes anything", async () => {
    const f = await containerFake({ goneProjects: ["dev-alice"] });
    await assert.rejects(
      provisionPod(podInputFor(f), f.deps, { unattended: true }),
      PodGoneError,
    );
    assert.deepEqual(provisionScripts(f), []);
  });

  it("the pod is torn down AFTER the read and BEFORE the flock: the guard answers changed, the re-read finds nothing, the cron stops", async () => {
    const record = await podRecordFixture();
    const gone: string[] = [];
    const f = await containerFake({
      hostRecord: record,
      goneProjects: gone,
      sshHook: (script) => {
        if (!script.includes("pod-selected=")) return undefined;
        gone.push("dev-alice");
        return "pod-guard=changed\n";
      },
    });
    await assert.rejects(
      provisionPod(podInputFor(f), f.deps, { unattended: true }),
      PodGoneError,
    );
    assert.equal(provisionScripts(f).length, 1);
  });

  it("a developer's own provision after a teardown that ran meanwhile creates the pod (the verb was asked for)", async () => {
    const record = await podRecordFixture();
    const gone: string[] = [];
    const f = await containerFake({
      hostRecord: record,
      goneProjects: gone,
      sshHook: (script) => {
        if (!script.includes("pod-selected=") || gone.length) return undefined;
        gone.push("dev-alice");
        return "pod-guard=changed\n";
      },
    });
    const r = await provisionPod(podInputFor(f), f.deps);
    assert.equal(provisionScripts(f).length, 2);
    assert.ok(provisionScripts(f)[1]?.includes("'absent'"));
    assert.ok(r.pod.members.length > 0);
  });
});

describe("a teardown keeps the record, marked, until everything it names is gone (executed)", () => {
  it("the teardown script prints the record, marks it `tearing-down` BEFORE anything comes down, removes the files and keeps only the record; the finish script removes it, and only when it is marked", async () => {
    const f = await containerFake({ hostRecord: await podRecordFixture() });
    await teardownPod(podInputFor(f), f.deps);
    const teardown = findScript(f, "down --remove-orphans");
    const finish = f.sshScripts.at(-1)!.script;

    const dir = tempDir("pod-down-");
    try {
      const root = path.join(dir, "opt", "factory");
      const live = path.join(root, "containers", "dev-alice");
      fs.mkdirSync(path.join(live, "hello"), { recursive: true });
      fs.mkdirSync(path.join(root, "dynamic"), { recursive: true });
      const record = await podRecordFixture();
      fs.writeFileSync(
        path.join(live, "container.json"),
        JSON.stringify(record),
      );
      fs.writeFileSync(path.join(live, "hello", "env"), "X=1\n");
      fs.writeFileSync(path.join(live, "net.env"), "X=1\n");
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "docker"), STDIN_DRAINING_DOCKER, {
        mode: 0o755,
      });
      const run = (script: string) =>
        spawnSync("bash", ["-c", script.replaceAll("/opt/factory", root)], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        });

      // A finish script on an UNMARKED record (a pod provisioned again meanwhile) leaves it.
      assert.equal(run(finish).status, 0);
      assert.equal(fs.existsSync(path.join(live, "container.json")), true);

      const down = run(teardown);
      assert.equal(down.status, 0);
      // The record the host held is printed, unmarked: the engine removes names from IT.
      assert.ok(down.stdout.includes("pod-record-begin"), down.stdout);
      assert.ok(down.stdout.includes('"project":"dev-alice"'), down.stdout);
      assert.ok(!down.stdout.includes("tearing-down"), down.stdout);
      // Everything but the record is gone; the record says what is happening.
      assert.deepEqual(fs.readdirSync(live).sort(), ["container.json"]);
      assertParts(
        JSON.parse(fs.readFileSync(path.join(live, "container.json"), "utf8")),
        { v: 2, phase: "tearing-down", project: "dev-alice" },
      );

      // A teardown again (the next verb) resumes: same answer, same state.
      assert.equal(run(teardown).status, 0);
      assert.deepEqual(fs.readdirSync(live), ["container.json"]);

      // The names and the device are gone: the record goes, and the directory with it.
      const done = run(finish);
      assert.equal(done.status, 0);
      assert.ok(done.stdout.includes("pod-removed=1"), done.stdout);
      assert.equal(fs.existsSync(live), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("select and sync plan from the host's record like provision does", () => {
  it("select after a ledger insert: the front door is verified against the LEDGER port, not the positional one", async () => {
    const record = await podRecordFixture({}, withLedger);
    const f = await containerFake({
      hostRecord: record,
      frontDoor: 2210,
      selectOutput: "selected acme/hello",
    });
    const r = await selectPod(podInputFor(f, { entry: "acme/hello" }), f.deps);
    assert.equal(r.member.plan.sshPort, 2210);
    assert.equal(r.verify.frontDoor, 2210);
  });

  it("sync with a started on-demand member: its container is synced and the pod keeps its names", async () => {
    const entries = defaultPodEntries().map((x) =>
      x.slug === "acme/hello" ? { ...x, start: "on-demand" as const } : x,
    );
    const record = await podRecordFixture({ entries }, (r) => {
      r.pod.started = ["acme/hello"];
    });
    const f = await containerFake({ hostRecord: record });
    const r = await syncPod(podInputFor(f, { entries }), f.deps);
    assert.deepEqual(r.pod.members.map((m) => m.slug).sort(), [
      "acme/hello",
      "acme/other",
    ]);
    const script = findScript(f, "factory-sync");
    assert.ok(script.includes("'dev-alice-hello-1'"), script);
  });

  it("sync guards the record it planned from, under the pod's flock", async () => {
    const f = await containerFake({ hostRecord: await podRecordFixture() });
    await syncPod(podInputFor(f), f.deps);
    const script = findScript(f, "factory-sync");
    assert.ok(script.includes("pod-guard=changed"), script);
    assert.ok(script.indexOf("flock") < script.indexOf("pod-guard=changed"));
  });
});

describe("the verbs the pod's state does not allow are refused before anything changes", () => {
  it("select and sync on a pod with no record say so and run no script that changes the host", async () => {
    const f = await containerFake();
    await assert.rejects(
      selectPod(podInputFor(f, { entry: "acme/hello" }), f.deps),
      { message: /holds no pod record — run provision first/ },
    );
    await assert.rejects(syncPod(podInputFor(f), f.deps), {
      message: /holds no pod record — run provision first/,
    });
    for (const s of f.sshScripts) {
      assert.ok(!s.script.includes("factory-pod-select"), s.script);
      assert.ok(!s.script.includes("factory-sync"), s.script);
    }
  });

  it("a pod left half torn down is not provisioned, synced or selected: teardown finishes it", async () => {
    const record = await podRecordFixture({}, (r) => {
      (r as { phase?: string }).phase = "tearing-down";
    });
    const f = await containerFake({ hostRecord: record });
    await assert.rejects(provisionPod(podInputFor(f), f.deps), {
      message: /half torn down/,
    });
    await assert.rejects(syncPod(podInputFor(f), f.deps), {
      message: /half torn down/,
    });
    assert.deepEqual(provisionScripts(f), []);
  });

  it("teardown reads the record UNDER the flock: the teardown script prints it, and no earlier read stands in for it", async () => {
    const record = await podRecordFixture();
    const f = await containerFake({ hostRecord: record });
    await teardownPod(podInputFor(f), f.deps);
    const reads = f.sshScripts
      .map((s) => s.script)
      .filter((s) => s.includes("pod-record-begin"));
    assert.equal(reads.length, 1);
    assert.ok(reads[0]?.includes("flock"));
    assert.ok(reads[0]?.includes("down --remove-orphans"));
  });
});
