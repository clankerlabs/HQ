import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The lifecycle kit is OWNED by `@clankerlabs/common` (`packages/common/src/core`). This
 * package carries a byte-for-byte copy so it never depends on common: the
 * copy is never edited here, and this test fails the moment the two differ.
 */
const REPO = path.resolve(__dirname, "..", "..", "..");
const PKG = path.resolve(__dirname, "..");

describe("the lifecycle kit copy", () => {
  for (const file of ["lifecycle.ts", "lifecycle-test.ts"]) {
    it(`src/lifecycle/${file} is byte-equal to common's`, () => {
      const source = fs.readFileSync(
        path.join(REPO, "packages", "common", "src", "core", file),
        "utf8",
      );
      const copy = fs.readFileSync(
        path.join(PKG, "src", "lifecycle", file),
        "utf8",
      );
      if (copy !== source)
        throw new Error(
          `copy packages/common/src/core/${file} over packages/orchestrator/src/lifecycle/${file}; the kit is owned by @clankerlabs/common`,
        );
    });
  }

  it("no source file of this package imports @clankerlabs/common", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.(ts|mjs|js)$/.test(e.name) &&
          /from\s+["']@clankerlabs\/common/.test(fs.readFileSync(p, "utf8"))
        )
          offenders.push(path.relative(PKG, p));
      }
    };
    walk(path.join(PKG, "src"));
    expect(offenders).toEqual([]);
  });
});
