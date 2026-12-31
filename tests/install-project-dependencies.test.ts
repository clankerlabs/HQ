import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";

/**
 * `scripts/factory/install-project-dependencies.sh`, EXECUTED in a scratch checkout with a stand-in `pnpm` that
 * only records its arguments. The pod's persistent volume keeps the site app's `node_modules` across recreates, and the
 * script reuses a tree that has the site's binary. A tree that has the binary but not a dependency the manifest
 * now names (for example a package whose scope changed while the old link stayed) is not usable: the dev server
 * cannot resolve its own config and never listens, so the provision fails its health probe.
 */
const SCRIPT = path.join(
  import.meta.dirname,
  "..",
  "scripts",
  "factory",
  "install-project-dependencies.sh",
);

function scratch(deps: Record<string, string>, linked: string[]): string {
  const root = tempDir("install-deps-");
  const site = path.join(root, "apps", "site");
  fs.mkdirSync(path.join(site, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(site, "node_modules", ".bin", "astro"), "");
  fs.writeFileSync(
    path.join(site, "package.json"),
    JSON.stringify({ name: "site", dependencies: deps }),
  );
  fs.writeFileSync(path.join(site, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  for (const name of linked) {
    fs.mkdirSync(path.join(site, "node_modules", name), { recursive: true });
  }
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "pnpm"),
    '#!/bin/sh\necho "pnpm $*" >> "$PNPM_LOG"\n',
    { mode: 0o755 },
  );
  return root;
}

function run(root: string): { out: string; installs: string[] } {
  const log = path.join(root, "pnpm.log");
  const r = spawnSync("bash", [SCRIPT], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
      PNPM_LOG: log,
    },
  });
  assert.equal(r.status, 0);
  const installs = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n")
    : [];
  return { out: r.stdout, installs };
}

/** The manifest's one dependency (a constant, so the line formats the same whatever the scope is called). */
const COMMON = { "@clankerlabs/common": "link:../../packages/common" };

describe("install-project-dependencies.sh", () => {
  it("installs when the tree has the binary but lacks a dependency the manifest names", () => {
    const root = scratch(COMMON, ["@other/common"]);
    const { out, installs } = run(root);
    assert.ok(out.includes("lacks: @clankerlabs/common"), out);
    assert.deepEqual(installs, ["pnpm install --frozen-lockfile"]);
  });

  it("keeps reusing a complete tree, restamping a changed manifest without an install", () => {
    const root = scratch(COMMON, ["@clankerlabs"]);
    fs.mkdirSync(
      path.join(root, "apps", "site", "node_modules", "@clankerlabs", "common"),
      { recursive: true },
    );
    const first = run(root);
    assert.ok(
      first.out.includes("dependencies usable; skipping repair"),
      first.out,
    );
    assert.deepEqual(first.installs, []);
    const second = run(root);
    assert.ok(second.out.includes("dependencies current: site"), second.out);
    assert.deepEqual(second.installs, []);
  });

  it("does not trust a stamp that says current while a dependency is missing", () => {
    const root = scratch({ left: "1.0.0" }, ["left"]);
    assert.deepEqual(run(root).installs, []);
    fs.rmSync(path.join(root, "apps", "site", "node_modules", "left"), {
      recursive: true,
    });
    assert.deepEqual(run(root).installs, ["pnpm install --frozen-lockfile"]);
  });
});
