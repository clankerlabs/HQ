import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  parseStorage,
  removePodStorage,
  renderStorageRemoval,
  storageListScript,
  storageRemoveScript,
} from "../../src/container/storage.js";
import type { PodPaths } from "../../src/container/layout.js";
import { containerFake, podInputFor } from "./helpers.js";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-storage-"));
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
    expect(r.removed.sort()).toEqual([
      "dev-alice_old-postgres-data",
      "dev-alice_old-repo-data",
    ]);
    expect(p.left()).toEqual([
      "dev-alice_hello-repo-data",
      "dev-alice_old-admin-repo-data",
      "dev-alice_pod-state",
    ]);
    expect(renderStorageRemoval(r)).toContain(
      "pod dev-alice: the storage of old is gone (2 volume(s))",
    );
  });

  it("without the exact confirmation it lists them and changes nothing", async () => {
    const p = await pod();
    for (const confirm of [undefined, "remove", "remove old-admin"])
      await expect(p.remove("old", confirm)).rejects.toThrow(
        /holds 2 volume\(s\) of old[^]*old-postgres-data[^]*--confirm "remove old"/,
      );
    expect(p.left()).toHaveLength(VOLUMES.length);
  });

  it("refuses a repository the fleet still lists", async () => {
    const p = await pod();
    await expect(p.remove("acme/hello", "remove hello")).rejects.toThrow(
      /hello is still in the fleet/,
    );
    expect(p.left()).toHaveLength(VOLUMES.length);
  });

  it("names what is left behind when the repository has nothing", async () => {
    const p = await pod();
    await expect(p.remove("gone", "remove gone")).rejects.toThrow(
      /no storage of gone; left by repositories no longer in the fleet: old, old-admin/,
    );
  });

  it("removes none of them while a container, stopped or not, uses one", async () => {
    const p = await pod(["dev-alice_old-repo-data"]);
    await expect(p.remove("old", "remove old")).rejects.toThrow(
      /still uses dev-alice_old-repo-data, so nothing was removed/,
    );
    expect(p.left()).toHaveLength(VOLUMES.length);
  });

  it("a cut-off answer is an error, never an empty pod", () => {
    expect(() =>
      parseStorage("storage=dev-alice_old-repo-data\n", "dev-alice"),
    ).toThrow(/storage-done/);
  });
});
