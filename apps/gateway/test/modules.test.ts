// The Worker workerd runs is one module, the bundle scripts/build.ts writes from src/index.ts: what it exports is
// what the rendered config names, so a class that is missing is a server that does not start.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { checkBundle } from "../src/server/serve.ts";
import {
  BUNDLE_DIR,
  renderConfig,
  WORKER_MODULES,
} from "../src/server/workerd-config.ts";

test("the bundle is there, the one module of the config, and exports the four Durable Object classes and the handler", () => {
  assert.doesNotThrow(checkBundle);
  const config = renderConfig({ objectsDir: "/data/objects" });
  const embedded = [
    ...config.matchAll(/\(name = "([^"]+)", esModule = embed "([^"]+)"\)/g),
  ];
  assert.deepEqual(
    embedded.map(([, name, file]) => [name, file]),
    [["gateway.js", path.join(BUNDLE_DIR, "gateway.js")]],
  );
  assert.deepEqual([...WORKER_MODULES], ["gateway.js"]);
  const meta = JSON.parse(
    readFileSync(path.join(BUNDLE_DIR, "gateway.meta.json"), "utf8"),
  );
  const bundle = meta.outputs["dist/gateway.js"];
  assert.equal(bundle.entryPoint, "src/index.ts");
  assert.deepEqual([...bundle.exports].sort(), [
    "Auth",
    "BoardObject",
    "BoardRegistry",
    "Workspace",
    "default",
  ]);
  const classes = [...config.matchAll(/className = "(\w+)"/g)].map(
    ([, name]) => name,
  );
  assert.deepEqual([...classes, "default"].sort(), [...bundle.exports].sort());
});

test("the bundle holds one copy of the sign-in's packages, this package's", () => {
  const { inputs } = JSON.parse(
    readFileSync(path.join(BUNDLE_DIR, "gateway.meta.json"), "utf8"),
  );
  const roots = new Set(
    Object.keys(inputs).flatMap(
      (file) =>
        /^(.*node_modules)\/(?:better-auth|kysely)\//.exec(file)?.[1] ?? [],
    ),
  );
  for (const root of roots) assert.match(root, /^node_modules/, root);
});
