import { spawnSync } from "node:child_process";
import * as path from "node:path";

/**
 * `scripts/render-base-image-smoke.ts` prints the member's capabilities and
 * security options from the engine's own pod compose, for the smoke
 * that boots the base image. This runs it, so a change to the compose that the smoke could not
 * consume (no list, no `no-new-privileges`) fails here first.
 */
describe("render-base-image-smoke", () => {
  const root = path.join(__dirname, "..");
  const run = spawnSync(
    "pnpm",
    ["exec", "tsx", "scripts/render-base-image-smoke.ts"],
    { cwd: root, encoding: "utf8" },
  );
  const lines = run.stdout.split("\n").filter(Boolean);

  it("exits cleanly and prints one docker argument per line", () => {
    expect(run.status).toBe(0);
    for (const l of lines) expect(l).toMatch(/^--[a-z-]+=\S+$/);
  });

  it("prints the hardened member: all dropped, a short list added back, no NET_ADMIN, NET_RAW or MKNOD", () => {
    expect(lines).toContain("--cap-drop=ALL");
    const added = lines
      .filter((l) => l.startsWith("--cap-add="))
      .map((l) => l.slice("--cap-add=".length));
    expect(added.length).toBeGreaterThan(0);
    expect(added).toContain("SETUID");
    for (const c of ["NET_ADMIN", "NET_RAW", "MKNOD", "SETFCAP", "SETPCAP"])
      expect(added).not.toContain(c);
    expect(lines).toContain("--security-opt=no-new-privileges:true");
    expect(lines).toContain("--env=FACTORY_SUDO=setup");
    expect(lines).toContain("--env=FACTORY_TAILNET=deny");
  });
});
