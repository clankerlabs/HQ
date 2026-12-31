/**
 * No file names the outside tool or service the design of a feature was compared with.
 * What a feature does is said in its own words; the name of where an idea came from is
 * not part of the product, and the public copy must not carry it.
 *
 * The name is put together at run time, so this file does not hold it either.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ROOT } from "./helpers/repository.ts";

const SKIP = new Set([
  "node_modules",
  ".git",
  ".local",
  "dist",
  "coverage",
  ".turbo",
]);
const NAMES = [["crab", "box"].join("")];

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (SKIP.has(e.name)) return [];
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return e.isFile() && fs.statSync(full).size < 2_000_000 ? [full] : [];
  });
}

describe("third-party tool names", () => {
  it("appear in no file", () => {
    const hits: string[] = [];
    for (const file of walk(ROOT)) {
      const text = fs.readFileSync(file, "utf8").toLowerCase();
      if (NAMES.some((n) => text.includes(n)))
        hits.push(path.relative(ROOT, file));
    }
    assert.deepEqual(hits, []);
  });
});
