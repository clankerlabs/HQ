import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";

/**
 * `scripts/render-base-image-smoke.ts` prints the member's capabilities and
 * security options from the engine's own pod compose, for the smoke
 * that boots the base image. This runs it, so a change to the compose that the smoke could not
 * consume (no list, no `no-new-privileges`) fails here first.
 */
describe("render-base-image-smoke", () => {
  const root = path.join(import.meta.dirname, "..");
  const run = spawnSync(
    process.execPath,
    ["scripts/render-base-image-smoke.ts"],
    { cwd: root, encoding: "utf8" },
  );
  const lines = run.stdout.split("\n").filter(Boolean);

  it("exits cleanly and prints one docker argument per line", () => {
    assert.equal(run.status, 0);
    for (const l of lines) assert.match(l, /^--[a-z-]+=\S+$/);
  });

  it("prints the hardened member: all dropped, a short list added back, no NET_ADMIN, NET_RAW or MKNOD", () => {
    assert.ok(lines.includes("--cap-drop=ALL"));
    const added = lines
      .filter((l) => l.startsWith("--cap-add="))
      .map((l) => l.slice("--cap-add=".length));
    assert.ok(added.length > 0);
    assert.ok(added.includes("SETUID"));
    for (const c of ["NET_ADMIN", "NET_RAW", "MKNOD", "SETFCAP", "SETPCAP"])
      assert.ok(!added.includes(c));
    assert.ok(lines.includes("--security-opt=no-new-privileges:true"));
    assert.ok(lines.includes("--env=FACTORY_SUDO=setup"));
    assert.ok(lines.includes("--env=FACTORY_TAILNET=deny"));
  });
});
