import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { tempDir, filesUnder } from "@clankerlabs/common/testing";
import { ROOT } from "./helpers/repository.ts";

/**
 * `@clankerlabs/common`'s `./core` and `./react` run on a React Native client, a Worker and
 * a Node server alike, so they type-check with NO DOM library and import no platform
 * module: a `document` reached by type, or a `node:` import, would bind them to one
 * runtime. An entry that is the web's by nature is not held to this.
 */
const PKG = path.join(ROOT, "packages", "common");

describe("@clankerlabs/common core and react are DOM-free", () => {
  const files = [
    ...filesUnder(path.join(PKG, "src", "core"), /\.tsx?$/),
    ...filesUnder(path.join(PKG, "src", "react"), /\.tsx?$/),
  ];

  it("finds the sources of both", () => {
    assert.deepEqual(
      [
        path.join("core", "index.ts"),
        path.join("core", "lifecycle.ts"),
        path.join("react", "index.ts"),
      ].filter(
        (x) =>
          !files
            .map((f) => path.relative(path.join(PKG, "src"), f))
            .includes(x),
      ),
      [],
    );
  });

  it("core imports nothing but its siblings; react imports react and core", () => {
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      const specifiers = [...text.matchAll(/from\s+"([^"]+)"/g)].map(
        (m) => m[1]!,
      );
      for (const s of specifiers) {
        const core = f.includes(`${path.sep}core${path.sep}`);
        if (s.startsWith(".")) continue;
        assert.deepEqual(
          { file: path.relative(ROOT, f), specifier: s },
          core
            ? "no bare import in core"
            : { file: path.relative(ROOT, f), specifier: "react" },
        );
      }
      assert.doesNotMatch(text, /from\s+"node:/);
    }
  });

  it("type-checks with lib ES2022 only (no DOM)", () => {
    const dir = tempDir("common-dom-free-");
    const config = {
      extends: path.join(ROOT, "tsconfig.base.json"),
      compilerOptions: {
        noEmit: true,
        allowImportingTsExtensions: true,
        lib: ["ES2022"],
        types: ["node"],
        jsx: "react-jsx",
        // The editor resolves the package's own node_modules; so must this.
        typeRoots: [
          path.join(ROOT, "node_modules", "@types"),
          path.join(PKG, "node_modules", "@types"),
        ],
      },
      files,
    };
    const file = path.join(dir, "tsconfig.json");
    fs.writeFileSync(file, JSON.stringify(config));
    const r = spawnSync(
      process.execPath,
      [path.join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", file],
      { encoding: "utf8", cwd: PKG },
    );
    assert.equal(r.stdout + r.stderr, "");
    assert.equal(r.status, 0);
  });
});
