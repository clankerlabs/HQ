import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { tempDir } from "@clankerlabs/common/testing";
import {
  egressSlotReleaseScript,
  egressSlotScript,
  parsePodState,
} from "../../src/container/pod-state.ts";
import { podTeardownScript } from "../../src/container/pod-teardown.ts";
import { podPaths } from "../../src/container/layout.ts";
import { EGRESS_SLOTS } from "../../src/container/egress.ts";
import { freshSpec } from "../helpers/specs.ts";

/**
 * The host's ledger of proxy networks, EXECUTED: the scripts run under a real
 * `flock` in a scratch folder standing in for the host's directory.
 */
describe("the proxy network ledger on the host (one slot per pod, never two pods on one)", () => {
  const dir = tempDir("slots-");
  const pathsFor = (project: string) => ({
    ...podPaths(freshSpec(), project),
    egressSlots: path.join(dir, "egress-slots"),
  });
  const slotOf = (project: string): number | "full" | "locked" | undefined => {
    const r = spawnSync(
      "bash",
      ["-c", egressSlotScript(pathsFor(project), project)],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0);
    return parsePodState(r.stdout).egressSlot;
  };

  it("the first pod takes slot 0, the next the lowest free one, and a pod asked again keeps its own", () => {
    assert.equal(slotOf("dev-alice"), 0);
    assert.equal(slotOf("dev-bob"), 1);
    assert.equal(slotOf("dev-alice"), 0);
    assert.equal(slotOf("dev-bob"), 1);
    assert.equal(
      fs.readFileSync(path.join(dir, "egress-slots", "1"), "utf8").trim(),
      "dev-bob",
    );
  });

  it("a purge gives the slot back and a teardown keeps it; the freed slot goes to the next new pod", () => {
    const purge = podTeardownScript({
      paths: pathsFor("dev-alice"),
      project: "dev-alice",
      removeVolumes: true,
    });
    const teardown = podTeardownScript({
      paths: pathsFor("dev-alice"),
      project: "dev-alice",
      removeVolumes: false,
    });
    assert.ok(purge.includes("pod-egress-slot-released="), purge);
    assert.ok(!teardown.includes("pod-egress-slot-released="), teardown);
    const r = spawnSync(
      "bash",
      ["-c", egressSlotReleaseScript(pathsFor("dev-alice"), "dev-alice")],
      { encoding: "utf8" },
    );
    assert.ok(r.stdout.includes("pod-egress-slot-released=0"), r.stdout);
    assert.equal(fs.existsSync(path.join(dir, "egress-slots", "0")), false);
    assert.equal(slotOf("dev-bob"), 1);
    assert.equal(slotOf("dev-carol"), 0);
  });

  it("forty first provisions at the same moment get forty different slots", async () => {
    const names = Array.from({ length: 40 }, (_, i) => `dev-user${i}`);
    const outs = await Promise.all(
      names.map(
        (project) =>
          new Promise<string>((resolve, reject) => {
            const c = spawn("bash", [
              "-c",
              egressSlotScript(pathsFor(project), project),
            ]);
            let out = "";
            c.stdout.on("data", (d: Buffer) => (out += d.toString()));
            c.on("error", reject);
            c.on("close", () => resolve(out));
          }),
      ),
    );
    const slots = outs.map((o) => parsePodState(o).egressSlot);
    for (const s of slots) assert.equal(typeof s, "number");
    assert.equal(new Set(slots).size, names.length);
  });

  it("a host with every slot held says so instead of handing one out twice", () => {
    const full = tempDir("slots-full-");
    fs.mkdirSync(path.join(full, "egress-slots"));
    for (let i = 0; i < EGRESS_SLOTS; i++)
      fs.writeFileSync(path.join(full, "egress-slots", String(i)), `p${i}\n`);
    const paths = {
      ...podPaths(freshSpec(), "dev-late"),
      egressSlots: path.join(full, "egress-slots"),
    };
    const r = spawnSync("bash", ["-c", egressSlotScript(paths, "dev-late")], {
      encoding: "utf8",
    });
    assert.equal(parsePodState(r.stdout).egressSlot, "full");
    // A pod that already holds one still gets its own.
    const mine = spawnSync("bash", ["-c", egressSlotScript(paths, "p17")], {
      encoding: "utf8",
    });
    assert.equal(parsePodState(mine.stdout).egressSlot, 17);
  });
});
