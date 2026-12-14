#!/usr/bin/env node
// The published package carries the board client. In a checkout and in a pod's image the coordinator is the
// folder beside this one (packages/coordinator, /opt/coordinator); a package installed from the registry has no
// folder beside it, so `prepack` copies the client's entry file, its sources and its manifest into dist/coordinator,
// which src/hq.mjs looks in after the sibling (for the client, and for its verb table, src/verbs.mjs,
// which hq routes by). Nothing is transformed: the client is plain JavaScript.
//
//   node scripts/vendor-coordinator.mjs            copy ../coordinator into dist/coordinator
import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** What a run of the client reads: its entry file, its sources (its verb table among them), and its manifest (its version and board pin). */
const VENDORED = ["bin", "src", "package.json"];

function vendorCoordinator({
  from = path.join(PKG, "..", "coordinator"),
  to = path.join(PKG, "dist", "coordinator"),
} = {}) {
  if (!existsSync(path.join(from, "bin", "coordinator.mjs")))
    throw new Error(`the coordinator client is not at ${from}`);
  rmSync(to, { recursive: true, force: true });
  for (const entry of VENDORED)
    cpSync(path.join(from, entry), path.join(to, entry), { recursive: true });
  return to;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const to = vendorCoordinator();
  if (!existsSync(path.join(to, "src", "verbs.mjs")))
    throw new Error(
      "the vendored client has no src/verbs.mjs: hq routes by it",
    );
  console.log(`vendored the coordinator client into ${path.relative(PKG, to)}`);
}
