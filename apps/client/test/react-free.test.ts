// test/react-free.test.ts -- the guard: no React, no renderer and no DOM in any
// plain TypeScript module under src/. Those are what node --test drives; the
// rendering lives in the .tsx files (src/app, src/chat, src/components).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
);
const FORBIDDEN = [
  /from ['"]react(-dom)?(\/[^'"]*)?['"]/,
  /\bdocument\./,
  /\bwindow\./,
  /requestAnimationFrame/,
];

// The declared boundary: what touches the browser itself. platform.ts is the injected host (localStorage).
const BOUNDARIES = new Set([
  "app/hooks.ts",
  "connectors/connecting-store.ts",
  "device/platform.ts",
  "device/push.ts",
  "device/quiet.ts",
  "device/theme.ts",
]);

// The shared modules the pure layer may import: the lifecycle kit and the questions of a
// value (zero dependencies, no DOM) and the brand's name.
// `node --test` reads it through test/register.ts.
const SHARED = new Set([
  "@clankerlabs/common/core/lifecycle",
  "@clankerlabs/common/core/values",
  "@brand/brand.json",
]);

const plain = () =>
  fs
    .readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter(
      (f) =>
        f.endsWith(".ts") &&
        !f.endsWith(".d.ts") &&
        !path.basename(f).startsWith("use-") &&
        !BOUNDARIES.has(f),
    )
    .map((f) => path.join(SRC, f));

test("every plain module of src is free of React, renderers and the DOM", () => {
  const files = plain();
  assert.ok(files.length >= 60, "the plain modules are there");
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    for (const re of FORBIDDEN)
      assert.ok(!re.test(text), `${path.basename(f)} matches ${re}`);
  }
});

test("the plain modules load under plain node and import nothing but each other and node:", async () => {
  for (const f of plain()) {
    const mod = await import(pathToFileURL(f).href);
    assert.equal(typeof mod, "object", path.basename(f));
    const text = fs.readFileSync(f, "utf8");
    for (const m of text.matchAll(/^import [^'"]*['"]([^'"]+)['"]/gm)) {
      const spec = m[1];
      assert.ok(spec, "an import names its module");
      assert.ok(
        spec.startsWith(".") || spec.startsWith("node:") || SHARED.has(spec),
        `${path.basename(f)} imports ${spec}: no dependency in the pure layer`,
      );
    }
  }
});
