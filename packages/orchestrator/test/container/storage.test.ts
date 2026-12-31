import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import {
  parseStorage,
  removePodStorage,
  renderStorageRemoval,
  storageListScript,
  storageRemoveScript,
} from "../../src/container/storage.ts";
import type { PodPaths } from "../../src/container/layout.ts";
import { containerFake, podInputFor } from "./helpers.ts";

/** `pod storage remove`: only what a repository that left the fleet left behind, only when typed out. */
const VOLUMES = [
  "dev-alice_hello-repo-data",
  "dev-alice_old-repo-data",
  "dev-alice_old-postgres-data",
  "dev-alice_old-admin-repo-data",
  "dev-alice_pod-state",
];

/** The two scripts, run for real against a `docker` that keeps its volumes in a folder. */
function machine(inUse: string[] = []) {
  const dir = tempDir("hq-storage-");
  const volumes = path.join(dir, "volumes");
  const bin = path.join(dir, "bin");
  for (const d of [volumes, bin]) fs.mkdirSync(d);
  for (const v of VOLUMES) fs.writeFileSync(path.join(volumes, v), "");
  fs.writeFileSync(
    path.join(bin, "docker"),
    `#!/bin/sh
case "$1 $2" in
  "volume ls") ls '${volumes}' ;;
  "ps -aq") for u in ${inUse.join(" ") || "''"}; do [ "$4" = "volume=$u" ] && echo c1; done; exit 0 ;;
  "volume rm") rm '${volumes}'/"$3" ;;
  *) exit 9 ;;
esac
`,
    { mode: 0o755 },
  );
  const paths = {
    dir: path.join(dir, "pod"),
    routes: path.join(dir, "routes", "pod.yml"),
    lock: path.join(dir, "lock"),
  } as unknown as PodPaths;
  const sh = (script: string) => {
    const r = spawnSync("bash", ["-c", script], {
      env: { PATH: `${bin}:${process.env.PATH}` },
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  return { paths, sh, left: () => fs.readdirSync(volumes).sort() };
}

/** The verb over a faked pod whose storage scripts run on `machine`. */
async function pod(inUse: string[] = []) {
  const m = machine(inUse);
  const f = await containerFake({
    sshHook: (script) =>
      script === storageListScript("dev-alice")
        ? m.sh(script)
        : script.includes("storage-removed=")
          ? m.sh(
              storageRemoveScript(
                m.paths,
                VOLUMES.filter((v) => script.includes(`'${v}'`)),
              ),
            )
          : undefined,
  });
  const remove = (repository: string, confirm?: string) =>
    removePodStorage(podInputFor(f), f.deps, { repository, confirm });
  return { remove, left: m.left };
}

describe("pod storage remove", () => {
  it("deletes every volume of that repository and no other, a longer name included", async () => {
    const p = await pod();
    const r = await p.remove("acme/old", "remove old");
    assert.deepEqual(r.removed.sort(), [
      "dev-alice_old-postgres-data",
      "dev-alice_old-repo-data",
    ]);
    assert.deepEqual(p.left(), [
      "dev-alice_hello-repo-data",
      "dev-alice_old-admin-repo-data",
      "dev-alice_pod-state",
    ]);
    assert.ok(
      renderStorageRemoval(r).includes(
        "pod dev-alice: the storage of old is gone (2 volume(s))",
      ),
    );
  });

  it("without the exact confirmation it lists them and changes nothing", async () => {
    const p = await pod();
    for (const confirm of [undefined, "remove", "remove old-admin"])
      await assert.rejects(p.remove("old", confirm), {
        message:
          /holds 2 volume\(s\) of old[^]*old-postgres-data[^]*--confirm "remove old"/,
      });
    assert.equal(p.left().length, VOLUMES.length);
  });

  it("refuses a repository the fleet still lists", async () => {
    const p = await pod();
    await assert.rejects(p.remove("acme/hello", "remove hello"), {
      message: /hello is still in the fleet/,
    });
    assert.equal(p.left().length, VOLUMES.length);
  });

  it("names what is left behind when the repository has nothing", async () => {
    const p = await pod();
    await assert.rejects(p.remove("gone", "remove gone"), {
      message:
        /no storage of gone; left by repositories no longer in the fleet: old, old-admin/,
    });
  });

  it("removes none of them while a container, stopped or not, uses one", async () => {
    const p = await pod(["dev-alice_old-repo-data"]);
    await assert.rejects(p.remove("old", "remove old"), {
      message: /still uses dev-alice_old-repo-data, so nothing was removed/,
    });
    assert.equal(p.left().length, VOLUMES.length);
  });

  it("a cut-off answer is an error, never an empty pod", () => {
    assert.throws(
      () => parseStorage("storage=dev-alice_old-repo-data\n", "dev-alice"),
      { message: /storage-done/ },
    );
  });
});
