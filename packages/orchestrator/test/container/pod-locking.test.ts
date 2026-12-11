import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  PodGoneError,
  provisionPod,
  selectPod,
  syncPod,
  teardownPod,
} from "../../src/container/lifecycle.js";
import { STDIN_DRAINING_DOCKER } from "../helpers/docker-stub.js";
import {
  containerFake,
  defaultPodEntries,
  fakeDigest,
  findScript,
  heredocFile,
  podInputFor,
  podRecordFixture,
} from "./helpers.js";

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
    expect(scripts).toHaveLength(2);
    // The first script carried the digest it was planned against; the second, the new one's.
    expect(scripts[0]).toContain(`'${fakeDigest(first)}'`);
    expect(scripts[1]).toContain(`'${fakeDigest(moved)}'`);
    const record = JSON.parse(
      heredocFile(
        scripts[1]!,
        "/opt/factory/containers/dev-alice/container.json.tmp",
      ),
    ) as { repos: { slug: string; sshPort?: number }[] };
    expect(
      record.repos.filter((x) => x.slug === "acme/hello").map((x) => x.sshPort),
    ).toEqual([2210]);
    expect(r.pod.members.find((m) => m.slug === "acme/hello")?.sshPort).toBe(
      2210,
    );
  });

  it("gives up after a bounded number of changed answers instead of looping", async () => {
    const f = await containerFake({
      hostRecord: await podRecordFixture(),
      sshHook: (script) =>
        script.includes("pod-selected=") ? "pod-guard=changed\n" : undefined,
    });
    await expect(provisionPod(podInputFor(f), f.deps)).rejects.toThrow(
      /kept changing while it was provisioned/,
    );
    expect(provisionScripts(f).length).toBeLessThanOrEqual(4);
  });

  it("the guard, executed: a record that is not the one expected stops the script before anything is staged", async () => {
    const f = await containerFake();
    await provisionPod(podInputFor(f), f.deps);
    const script = findScript(f, "pod-selected=");
    expect(script).toContain("'absent'");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pod-guard-"));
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
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("pod-guard=changed");
      expect(r.stdout).not.toContain("pod-selected=");
      expect(fs.readdirSync(live).sort()).toEqual(before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the cron never rebuilds a pod a teardown or purge removed", () => {
  it("unattended provision of a pod whose record is gone is PodGoneError, and no script writes anything", async () => {
    const f = await containerFake({ goneProjects: ["dev-alice"] });
    await expect(
      provisionPod(podInputFor(f), f.deps, { unattended: true }),
    ).rejects.toThrow(PodGoneError);
    expect(provisionScripts(f)).toEqual([]);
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
    await expect(
      provisionPod(podInputFor(f), f.deps, { unattended: true }),
    ).rejects.toThrow(PodGoneError);
    expect(provisionScripts(f)).toHaveLength(1);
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
    expect(provisionScripts(f)).toHaveLength(2);
    expect(provisionScripts(f)[1]).toContain("'absent'");
    expect(r.pod.members.length).toBeGreaterThan(0);
  });
});

describe("a teardown keeps the record, marked, until everything it names is gone (executed)", () => {
  it("the teardown script prints the record, marks it `tearing-down` BEFORE anything comes down, removes the files and keeps only the record; the finish script removes it, and only when it is marked", async () => {
    const f = await containerFake({ hostRecord: await podRecordFixture() });
    await teardownPod(podInputFor(f), f.deps);
    const teardown = findScript(f, "down --remove-orphans");
    const finish = f.sshScripts.at(-1)!.script;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pod-down-"));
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
      expect(run(finish).status).toBe(0);
      expect(fs.existsSync(path.join(live, "container.json"))).toBe(true);

      const down = run(teardown);
      expect(down.status).toBe(0);
      // The record the host held is printed, unmarked: the engine removes names from IT.
      expect(down.stdout).toContain("pod-record-begin");
      expect(down.stdout).toContain('"project":"dev-alice"');
      expect(down.stdout).not.toContain("tearing-down");
      // Everything but the record is gone; the record says what is happening.
      expect(fs.readdirSync(live).sort()).toEqual(["container.json"]);
      expect(
        JSON.parse(fs.readFileSync(path.join(live, "container.json"), "utf8")),
      ).toMatchObject({ v: 2, phase: "tearing-down", project: "dev-alice" });

      // A teardown again (the next verb) resumes: same answer, same state.
      expect(run(teardown).status).toBe(0);
      expect(fs.readdirSync(live)).toEqual(["container.json"]);

      // The names and the device are gone: the record goes, and the directory with it.
      const done = run(finish);
      expect(done.status).toBe(0);
      expect(done.stdout).toContain("pod-removed=1");
      expect(fs.existsSync(live)).toBe(false);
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
    expect(r.member.plan.sshPort).toBe(2210);
    expect(r.verify.frontDoor).toBe(2210);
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
    expect(r.pod.members.map((m) => m.slug).sort()).toEqual([
      "acme/hello",
      "acme/other",
    ]);
    const script = findScript(f, "factory-sync");
    expect(script).toContain("'dev-alice-hello-1'");
  });

  it("sync guards the record it planned from, under the pod's flock", async () => {
    const f = await containerFake({ hostRecord: await podRecordFixture() });
    await syncPod(podInputFor(f), f.deps);
    const script = findScript(f, "factory-sync");
    expect(script).toContain("pod-guard=changed");
    expect(script.indexOf("flock")).toBeLessThan(
      script.indexOf("pod-guard=changed"),
    );
  });
});

describe("the verbs the pod's state does not allow are refused before anything changes", () => {
  it("select and sync on a pod with no record say so and run no script that changes the host", async () => {
    const f = await containerFake();
    await expect(
      selectPod(podInputFor(f, { entry: "acme/hello" }), f.deps),
    ).rejects.toThrow("holds no pod record — run provision first");
    await expect(syncPod(podInputFor(f), f.deps)).rejects.toThrow(
      "holds no pod record — run provision first",
    );
    for (const s of f.sshScripts) {
      expect(s.script).not.toContain("factory-pod-select");
      expect(s.script).not.toContain("factory-sync");
    }
  });

  it("a pod left half torn down is not provisioned, synced or selected: teardown finishes it", async () => {
    const record = await podRecordFixture({}, (r) => {
      (r as { phase?: string }).phase = "tearing-down";
    });
    const f = await containerFake({ hostRecord: record });
    await expect(provisionPod(podInputFor(f), f.deps)).rejects.toThrow(
      /half torn down/,
    );
    await expect(syncPod(podInputFor(f), f.deps)).rejects.toThrow(
      /half torn down/,
    );
    expect(provisionScripts(f)).toEqual([]);
  });

  it("teardown reads the record UNDER the flock: the teardown script prints it, and no earlier read stands in for it", async () => {
    const record = await podRecordFixture();
    const f = await containerFake({ hostRecord: record });
    await teardownPod(podInputFor(f), f.deps);
    const reads = f.sshScripts
      .map((s) => s.script)
      .filter((s) => s.includes("pod-record-begin"));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain("flock");
    expect(reads[0]).toContain("down --remove-orphans");
  });
});
