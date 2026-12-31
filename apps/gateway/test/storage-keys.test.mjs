// The Durable Objects' storage identity: workerd files each namespace under
// <data>/objects/<uniqueKey>, and every existing volume holds its state under
// these keys. A different key would be an empty namespace (every workspace and
// sign-in token gone), so they are pinned.
import test from "node:test";
import assert from "node:assert/strict";
import { renderConfig, STORAGE_KEYS } from "../src/server/workerd-config.ts";

test("the Durable Object namespaces keep their on-disk storage keys", () => {
  assert.deepEqual(
    { ...STORAGE_KEYS },
    {
      workspace: "clankbase-workspace",
      auth: "clankbase-auth",
      board: "clankbase-board",
      boardRegistry: "clankbase-board-registry",
    },
  );
  const config = renderConfig({ objectsDir: "/data/objects" });
  assert.match(
    config,
    /className = "Workspace", uniqueKey = "clankbase-workspace"/,
  );
  assert.match(config, /className = "Auth", uniqueKey = "clankbase-auth"/);
  assert.match(
    config,
    /className = "BoardObject", uniqueKey = "clankbase-board", enableSql = true/,
  );
  assert.match(
    config,
    /className = "BoardRegistry", uniqueKey = "clankbase-board-registry", enableSql = true/,
  );
  assert.match(
    config,
    /name = "BOARD", durableObjectNamespace = "BoardObject"/,
  );
  assert.match(
    config,
    /name = "BOARD_REGISTRY", durableObjectNamespace = "BoardRegistry"/,
  );
});
