import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * What `@clankerlabs/orchestrator` offers: the framework's typed API at `.`, the static-site
 * toolkit's files under `./deploy/*`, the replicator's under `./replicator/*`, nothing else, and the `orchestrator` CLI as its bin. The
 * toolkit folder keeps its own package.json.
 */
const ROOT = path.resolve(__dirname, "..");
const pkg = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
);

describe("@clankerlabs/orchestrator package surface", () => {
  it("exports the API and the toolkit's files, and every exported file exists", () => {
    expect(Object.keys(pkg.exports).sort()).toEqual([
      ".",
      "./deploy/*",
      "./package.json",
      "./replicator/*",
    ]);
    for (const target of [pkg.exports["."].types, pkg.exports["."].default])
      expect(fs.existsSync(path.join(ROOT, target))).toBe(true);
    expect(pkg.main).toBe(pkg.exports["."].default.replace("./", ""));
    expect(fs.existsSync(path.join(ROOT, "deploy", "cli.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, "replicator", "export.mjs"))).toBe(
      true,
    );
    expect(pkg.files).toContain("replicator");
  });

  it("the CLI is the package's bin, and the package depends on no other package of ours", () => {
    expect(pkg.bin.orchestrator).toBe("./bin/orchestrator.js");
    expect(fs.existsSync(path.join(ROOT, "bin", "orchestrator.js"))).toBe(true);
    expect(pkg.peerDependencies ?? {}).toEqual({});
    for (const name of Object.keys(pkg.dependencies))
      expect(name.startsWith("@clankerlabs/")).toBe(false);
  });

  it("the toolkit folder is its own package with no dependency of any kind", () => {
    const deploy = JSON.parse(
      fs.readFileSync(path.join(ROOT, "deploy", "package.json"), "utf8"),
    );
    expect(deploy.name).not.toBe(pkg.name);
    expect(deploy.dependencies ?? {}).toEqual({});
    expect(deploy.peerDependencies ?? {}).toEqual({});
  });

  it("a pack holds bin/, src/, host/, standards/, templates/, deploy/ (without the toolkit's tests), replicator/, the mail service bundle and the package.json", () => {
    const r = spawnSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    const files: string[] = JSON.parse(r.stdout)[0].files.map(
      (f: { path: string }) => f.path,
    );
    expect(files).toContain("src/index.ts");
    expect(files).toContain("src/cli.ts");
    expect(files).toContain("bin/orchestrator.js");
    expect(files).toContain("deploy/cli.mjs");
    expect(files).toContain("replicator/export.mjs");
    expect(files).toContain("replicator/lib/deny.mjs");
    expect(files).toContain("package.json");
    expect(files).toContain("mail/service.mjs");
    expect(
      files.filter(
        (f) =>
          !/^(bin|src|host|standards|templates|deploy|replicator)\//.test(f) &&
          f !== "mail/service.mjs" &&
          f !== "package.json" &&
          !/^(README|LICENSE)/i.test(f),
      ),
    ).toEqual([]);
    expect(files.some((f) => f.startsWith("deploy/test/"))).toBe(false);
    expect(files.some((f) => /^(test|scripts)\//.test(f))).toBe(false);
    expect(files.some((f) => f.includes("node_modules"))).toBe(false);
  });
});
