// The worker's modules are listed twice -- lib/serve.mjs (the config `gateway
// serve` renders) and workerd.capnp (the checked-in one) -- and they must agree.
// Both name ONE module now, the bundle scripts/build.mjs writes from src/; the
// bundle's metafile says which source files it holds, and every module under src/
// (the app's own, under src/app/, are embedded by the app worker) must be in it:
// a file left out is an import that fails at boot.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { BUNDLE_DIR, MODULES, checkBundle, workerSource } from "../lib/serve.mjs";
import { projectRoot } from "./helpers.mjs";

test("workerd.capnp and lib/serve.mjs list the same one module, the bundle, and it exists", () => {
  const capnp = readFileSync(path.join(projectRoot, "workerd.capnp"), "utf8");
  const listed = [...capnp.matchAll(/\(name = "([^"]+)", esModule = embed "dist\/([^"]+)"\)/g)];
  assert.deepEqual(listed.map((m) => m[1]), [...MODULES]);
  for (const [, name, file] of listed) assert.equal(name, file, "the module is named for its file");
  assert.equal(MODULES.length, 1);
  assert.equal(workerSource, path.join(BUNDLE_DIR, "gateway.js"));
  assert.ok(existsSync(workerSource), "pnpm run build wrote dist/gateway.js (pnpm test runs it first)");
  assert.doesNotThrow(checkBundle);
  assert.doesNotMatch(capnp, /embed "src\//, "no source file is embedded directly any more");
});

test("the bundle holds every module under src/ (the app's own excepted), and exports the four Durable Object classes and the handler", () => {
  const meta = JSON.parse(readFileSync(path.join(BUNDLE_DIR, "gateway.meta.json"), "utf8"));
  // Dependencies are not sources of this unit: node_modules, and the shared package
  // (`@clankerlabs/common`, linked, so its files sit outside this directory).
  const inputs = Object.keys(meta.inputs)
    .filter((f) => !f.includes("node_modules/"))
    .map((f) => path.relative(path.join(projectRoot, "src"), path.resolve(projectRoot, f)))
    .filter((f) => !f.startsWith(".."))
    .sort();
  // The modules of src/ and of src/board/ (the boards' objects): every `.js` file but the app's own folder.
  const sources = ["", "board"]
    .flatMap((dir) => readdirSync(path.join(projectRoot, "src", dir)).filter((f) => f.endsWith(".js")).map((f) => path.join(dir, f)))
    .sort();
  assert.deepEqual(inputs, sources);
  const out = meta.outputs[Object.keys(meta.outputs).find((o) => o.endsWith("gateway.js"))];
  assert.equal(out.entryPoint, "src/index.js");
  assert.deepEqual([...out.exports].sort(), ["Auth", "BoardObject", "BoardRegistry", "Workspace", "default"]);
});
