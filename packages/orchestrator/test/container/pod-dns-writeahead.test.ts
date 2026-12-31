import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { STDIN_DRAINING_DOCKER } from "../helpers/docker-stub.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { syncPod } from "../../src/container/pod-sync.ts";
import { teardownPod } from "../../src/container/pod-teardown.ts";
import { type PodRecord } from "../../src/container/pod-record.ts";
import {
  containerFake,
  findScript,
  heredocFile,
  podInputFor,
  podRecordFixture,
} from "./helpers.ts";

/**
 * The DNS names a pod owes are written into its record BEFORE
 * DNS is called and cleared after the call succeeded. A crash between the host script and the
 * publish, or a removal DNS refused, is finished by the next run.
 */

const OLD = "old-dev-alice.acme.example";
const TAGGED = {
  [OLD]: [
    {
      id: "old",
      name: OLD,
      type: "CNAME",
      content: "x",
      comment: "managed-by=factory/acme-hel1",
    },
  ],
};

/**
 * DNS refuses every REMOVAL (the zone API refuses a delete), reads and adds still answer: the names a
 * provision needs are published before its containers start, so a zone that refused those would stop
 * the run before the host script, where there is no window to test.
 */
const DNS_DOWN = (c: { url: string; method: string }) =>
  c.url.includes("/dns_records") && c.method === "DELETE"
    ? { status: 500, body: { success: false, errors: [{ message: "down" }] } }
    : undefined;

/** A pod record whose member `gone` held an extra name the plan no longer has. */
async function recordWithDeparted(): Promise<PodRecord> {
  return podRecordFixture({}, (r) => {
    r.repos.push({
      kind: "container",
      slug: "acme/gone",
      url: "https://github.com/acme/gone",
      name: "gone",
      service: "gone",
      container: "dev-alice-gone-1",
      sshPort: 2209,
      ports: [],
      hostnames: ["dev-alice.acme.example", OLD],
      health: "/",
      netns: "shared",
      preserveVolumes: true,
      path: "/workspace/gone",
      sibling: true,
      fleet: { ref: "main", sha: "9".repeat(40), devcontainerPath: "x" },
    });
  });
}

const installedRecord = (script: string): PodRecord =>
  JSON.parse(
    heredocFile(script, "/opt/factory/containers/dev-alice/container.json.tmp"),
  ) as PodRecord;

const calls = (f: { calls: { method: string; url: string }[] }, m: string) =>
  f.calls.filter((c) => c.method === m && c.url.includes("/dns_records"));

describe("a provision writes the names it drops into the record before it calls DNS", () => {
  it("publishes the names the pod holds BEFORE its containers start: a zone that refuses to add one stops the run with nothing changed on the host", async () => {
    const f = await containerFake({
      hostRecord: await podRecordFixture(),
      extraRoutes: [
        (c: { url: string; method: string }) =>
          c.url.includes("/dns_records") && c.method === "POST"
            ? {
                status: 500,
                body: { success: false, errors: [{ message: "down" }] },
              }
            : undefined,
      ],
    });
    await assert.rejects(provisionPod(podInputFor(f), f.deps));
    // The members' provision hooks call the pod's own public names at boot, so a name that
    // cannot be added is a failed provision before compose, not a pod that boots without it.
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("pod-selected=")),
      false,
    );
  });

  it("the record the script installs owes the departed name, and a DNS that fails leaves it owed", async () => {
    const f = await containerFake({
      hostRecord: await recordWithDeparted(),
      records: TAGGED,
      extraRoutes: [DNS_DOWN],
    });
    await assert.rejects(provisionPod(podInputFor(f), f.deps));
    // The crash window: the script ran, DNS did not take it.
    const script = findScript(f, "pod-selected=");
    const owed = installedRecord(script);
    assert.deepEqual(owed.pod.dns?.pendingPrune, [OLD]);
    // Nothing cleared it: no patch ran.
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("pod-record-patched=1")),
      false,
    );
  });

  it("the next run finishes it: the departed name is removed and the record stops owing it", async () => {
    // The state the crash left: the installed record, owing OLD (the plan no longer holds it).
    const crashed = await containerFake({
      hostRecord: await recordWithDeparted(),
      records: TAGGED,
      extraRoutes: [DNS_DOWN],
    });
    await assert.rejects(provisionPod(podInputFor(crashed), crashed.deps));
    const left = installedRecord(findScript(crashed, "pod-selected="));

    const next = await containerFake({ hostRecord: left, records: TAGGED });
    await provisionPod(podInputFor(next), next.deps);
    assert.deepEqual(
      calls(next, "DELETE").map((c) => c.url.split("/").pop()),
      ["old"],
    );
    const patch = next.sshScripts.find((s) =>
      s.script.includes("pod-record-patched=1"),
    )!;
    assert.ok(
      patch.script.includes("del(.pod.dns.pendingPrune)"),
      patch.script,
    );
    assert.ok(patch.script.includes('"published"'), patch.script);
  });

  it("a provision that drops nothing writes no `dns` into a record that had none, and runs no patch", async () => {
    const f = await containerFake({
      hostRecord: await podRecordFixture(),
    });
    await provisionPod(podInputFor(f), f.deps);
    assert.equal(
      installedRecord(findScript(f, "pod-selected=")).pod.dns,
      undefined,
    );
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("pod-record-patched=1")),
      false,
    );
  });
});

describe("sync finishes what an earlier run owed", () => {
  it("a record that owes a name has it removed by sync, and then stops owing it", async () => {
    const owing = await podRecordFixture({}, (r) => {
      r.pod.dns = {
        published: ["dev-alice.acme.example"],
        pendingPrune: [OLD],
      };
    });
    const f = await containerFake({ hostRecord: owing, records: TAGGED });
    await syncPod(podInputFor(f), f.deps);
    assert.deepEqual(
      calls(f, "DELETE").map((c) => c.url.split("/").pop()),
      ["old"],
    );
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("del(.pod.dns.pendingPrune)")),
      true,
    );
  });
});

describe("a teardown whose DNS removal fails leaves the pod owing its names", () => {
  it("the tombstone carries every name before DNS is called, the record stays, and the next teardown finishes the removal", async () => {
    const record = await recordWithDeparted();
    const f = await containerFake({
      hostRecord: record,
      records: TAGGED,
      extraRoutes: [DNS_DOWN],
    });
    await assert.rejects(teardownPod(podInputFor(f), f.deps));
    const script = findScript(f, "down --remove-orphans");
    // The names are written into the record by the script, under the flock, before DNS.
    assert.ok(script.includes(".pod.dns.pendingPrune"), script);
    assert.ok(
      script.includes(
        JSON.stringify([
          "dev-alice.acme.example",
          "docs-dev-alice.acme.example",
        ]),
      ),
      script,
    );
    // The record was NOT removed: the finish script never ran.
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("pod-removed=1")),
      false,
    );

    // The next run: the host holds the tombstone the script made.
    const tomb = {
      ...record,
      phase: "tearing-down",
      pod: {
        ...record.pod,
        dns: { published: [], pendingPrune: ["dev-alice.acme.example", OLD] },
      },
    };
    const next = await containerFake({ hostRecord: tomb, records: TAGGED });
    await teardownPod(podInputFor(next), next.deps);
    assert.ok(
      calls(next, "DELETE")
        .map((c) => c.url.split("/").pop())
        .includes("old"),
    );
    assert.ok(next.sshScripts.at(-1)!.script.includes("pod-removed=1"));
  });
});

describe("the tombstone's pending set, executed", () => {
  it("the teardown script writes every name the record holds, owes or is planned into pendingPrune, once, under the flock", async () => {
    const record = await recordWithDeparted();
    record.pod.dns = {
      published: ["pub.acme.example"],
      pendingPrune: ["pend.acme.example"],
    };
    const f = await containerFake({ hostRecord: record, records: TAGGED });
    await teardownPod(podInputFor(f), f.deps);
    const script = findScript(f, "down --remove-orphans");
    const dir = tempDir("pod-dns-down-");
    try {
      const root = path.join(dir, "opt", "factory");
      const live = path.join(root, "containers", "dev-alice");
      fs.mkdirSync(live, { recursive: true });
      fs.mkdirSync(path.join(root, "dynamic"), { recursive: true });
      fs.writeFileSync(
        path.join(live, "container.json"),
        JSON.stringify(record),
      );
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "docker"), STDIN_DRAINING_DOCKER, {
        mode: 0o755,
      });
      const r = spawnSync(
        "bash",
        ["-c", script.replaceAll("/opt/factory", root)],
        {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        },
      );
      assert.equal(r.status, 0);
      const tomb = JSON.parse(
        fs.readFileSync(path.join(live, "container.json"), "utf8"),
      ) as PodRecord;
      assert.equal(tomb.phase, "tearing-down");
      assert.deepEqual(
        tomb.pod.dns?.pendingPrune,
        [
          "dev-alice.acme.example",
          "docs-dev-alice.acme.example",
          OLD,
          "pend.acme.example",
          "pub.acme.example",
        ].sort(),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
