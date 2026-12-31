import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * `@clankerlabs/common`'s `./core` and `./react` run on a React Native client, a Worker and
 * a Node server alike, so they type-check with NO DOM library and import no platform
 * module: a `document` reached by type, or a `node:` import, would bind them to one
 * runtime. An entry that is the web's by nature is not held to this.
 */
const ROOT = path.resolve(__dirname, "..");
const PKG = path.join(ROOT, "packages", "common");

function sources(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? sources(path.join(dir, e.name))
        : /\.tsx?$/.test(e.name)
          ? [path.join(dir, e.name)]
          : [],
    );
}

describe("@clankerlabs/common core and react are DOM-free", () => {
  const files = [
    ...sources(path.join(PKG, "src", "core")),
    ...sources(path.join(PKG, "src", "react")),
  ];

  it("finds the sources of both", () => {
    expect(files.map((f) => path.relative(path.join(PKG, "src"), f))).toEqual(
      expect.arrayContaining([
        path.join("core", "index.ts"),
        path.join("core", "lifecycle.ts"),
        path.join("react", "index.ts"),
      ]),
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
        expect({ file: path.relative(ROOT, f), specifier: s }).toEqual(
          core
            ? "no bare import in core"
            : { file: path.relative(ROOT, f), specifier: "react" },
        );
      }
      expect(text).not.toMatch(/from\s+"node:/);
    }
  });

  it("type-checks with lib ES2022 only (no DOM)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "common-dom-free-"));
    const config = {
      extends: path.join(ROOT, "tsconfig.base.json"),
      compilerOptions: {
        noEmit: true,
        lib: ["ES2022"],
        types: ["node"],
        jsx: "react-jsx",
        // ts-jest and the editor resolve the package's own node_modules; so must this.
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
    expect(r.stdout + r.stderr).toBe("");
    expect(r.status).toBe(0);
  }, 120_000);
});
