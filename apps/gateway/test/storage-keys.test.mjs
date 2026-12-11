// The Durable Objects' storage identity: workerd files each namespace under
// <data>/objects/<uniqueKey>, and every existing volume holds its state under
// these keys. A different key would be an empty namespace (every workspace and
// sign-in token gone), so they are pinned.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderConfig, STORAGE_KEYS } from "../lib/serve.mjs";

test("the Durable Object namespaces keep their on-disk storage keys", () => {
  assert.deepEqual({ ...STORAGE_KEYS }, { workspace: "clankbase-workspace", auth: "clankbase-auth", board: "clankbase-board", boardRegistry: "clankbase-board-registry" });
  const config = renderConfig({ objectsDir: "/data/objects" });
  assert.match(config, /className = "Workspace", uniqueKey = "clankbase-workspace"/);
  assert.match(config, /className = "Auth", uniqueKey = "clankbase-auth"/);
  assert.match(config, /className = "BoardObject", uniqueKey = "clankbase-board", enableSql = true/);
  assert.match(config, /className = "BoardRegistry", uniqueKey = "clankbase-board-registry", enableSql = true/);
  assert.match(config, /name = "BOARD", durableObjectNamespace = "BoardObject"/);
  assert.match(config, /name = "BOARD_REGISTRY", durableObjectNamespace = "BoardRegistry"/);
});

test("the checked-in config binds the same objects as the one the server renders", () => {
  const classes = (text) => [...text.matchAll(/className = "(\w+)"/g)].map((m) => m[1]).sort();
  const objectBindings = (text) => [...text.matchAll(/\(name = "(\w+)", durableObjectNamespace = "(\w+)"\)/g)].map((m) => `${m[1]}=${m[2]}`).sort();
  const checkedIn = readFileSync(new URL("../workerd.capnp", import.meta.url), "utf8");
  const rendered = renderConfig({ objectsDir: "/data/objects" });
  assert.deepEqual(classes(checkedIn), ["Auth", "BoardObject", "BoardRegistry", "Workspace"]);
  assert.deepEqual(classes(checkedIn), classes(rendered));
  assert.deepEqual(objectBindings(checkedIn), objectBindings(rendered));
  // The board objects keep their data in SQLite, in the checked-in file as in the rendered one.
  for (const text of [checkedIn, rendered]) {
    assert.match(text, /className = "BoardObject", uniqueKey = "[\w-]+", enableSql = true/);
    assert.match(text, /className = "BoardRegistry", uniqueKey = "[\w-]+", enableSql = true/);
  }
});
