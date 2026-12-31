import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * What `@clankerlabs/orchestrator` offers: the framework's typed API at `.`, nothing else, and the
 * `orchestrator` CLI as its bin. The static-site toolkit (`deploy/`) and the replicator ship in the
 * pack and are run by their file paths; the toolkit folder keeps its own package.json.
 */
const ROOT = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
);

describe("@clankerlabs/orchestrator package surface", () => {
  it("exports the API, and every exported file exists", () => {
    assert.deepEqual(Object.keys(pkg.exports).sort(), [".", "./package.json"]);
    for (const target of [pkg.exports["."].types, pkg.exports["."].default])
      assert.equal(fs.existsSync(path.join(ROOT, target)), true);
    assert.equal(pkg.main, pkg.exports["."].default.replace("./", ""));
    assert.equal(
      fs.existsSync(path.join(ROOT, "src", "deploy", "cli.ts")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(ROOT, "src", "replicator", "export.ts")),
      true,
    );
    assert.ok(pkg.files.includes("src"));
  });

  it("the CLI is the package's bin, and the shared package is the one of ours it depends on", () => {
    assert.equal(pkg.bin.orchestrator, "./bin/orchestrator.js");
    assert.equal(
      fs.existsSync(path.join(ROOT, "bin", "orchestrator.js")),
      true,
    );
    assert.deepEqual(pkg.peerDependencies ?? {}, {});
    assert.deepEqual(
      Object.keys(pkg.dependencies).filter((n) =>
        n.startsWith("@clankerlabs/"),
      ),
      ["@clankerlabs/common"],
    );
  });

  it("the toolkit folder is its own package with no dependency of any kind", () => {
    const deploy = JSON.parse(
      fs.readFileSync(path.join(ROOT, "src", "deploy", "package.json"), "utf8"),
    );
    assert.notEqual(deploy.name, pkg.name);
    assert.deepEqual(deploy.dependencies ?? {}, {});
    assert.deepEqual(deploy.peerDependencies ?? {}, {});
  });

  it("a pack holds bin/, src/, host/, standards/, templates/, deploy/ (without the toolkit's tests), replicator/, the mail service bundle and the package.json", () => {
    const r = spawnSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(r.status, 0);
    const files: string[] = JSON.parse(r.stdout)[0].files.map(
      (f: { path: string }) => f.path,
    );
    assert.ok(files.includes("src/index.ts"));
    assert.ok(files.includes("src/cli.ts"));
    assert.ok(files.includes("bin/orchestrator.js"));
    assert.ok(files.includes("src/deploy/cli.ts"));
    assert.ok(files.includes("src/replicator/export.ts"));
    assert.ok(files.includes("src/replicator/lib/deny.ts"));
    assert.ok(files.includes("package.json"));
    assert.ok(files.includes("mail/service.mjs"));
    assert.deepEqual(
      files.filter(
        (f) =>
          !/^(bin|src|host|standards|templates|deploy|replicator)\//.test(f) &&
          f !== "mail/service.mjs" &&
          f !== "package.json" &&
          !/^(README|LICENSE)/i.test(f),
      ),
      [],
    );
    assert.equal(
      files.some((f) => f.startsWith("deploy/test/")),
      false,
    );
    assert.equal(
      files.some((f) => /^(test|scripts)\//.test(f)),
      false,
    );
    assert.equal(
      files.some((f) => f.includes("node_modules")),
      false,
    );
  });
});
