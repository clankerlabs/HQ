#!/usr/bin/env node
// The published package carries the board client. In a checkout and in a pod's image the coordinator is the
// folder beside this one (packages/coordinator, /opt/coordinator); a package installed from the registry has no
// folder beside it, so `prepack` copies the client's entry file, its sources and its manifest into dist/coordinator,
// which src/hq.mjs looks in after the sibling. Nothing is transformed: the client is plain JavaScript.
//
//   node scripts/vendor-coordinator.mjs            copy ../coordinator into dist/coordinator
//   node scripts/vendor-coordinator.mjs --check    exit 1 unless dist/coordinator matches ../coordinator
import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** What a run of the client reads: its entry file, its sources, and its manifest (its version and board pin). */
export const VENDORED = ["bin", "src", "package.json"];

export function vendorCoordinator({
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

function files(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const file = path.join(dir, e.name);
    return e.isDirectory() ? files(file, base) : [path.relative(base, file)];
  });
}

/** The files of `to` that differ from `from`, or that one side lacks. */
export function vendorDrift({
  from = path.join(PKG, "..", "coordinator"),
  to = path.join(PKG, "dist", "coordinator"),
} = {}) {
  const want = VENDORED.flatMap((entry) => {
    const file = path.join(from, entry);
    return statSync(file).isDirectory()
      ? files(file).map((f) => path.join(entry, f))
      : [entry];
  }).sort();
  const have = existsSync(to) ? files(to).sort() : [];
  const drift = new Set([
    ...want.filter((f) => !have.includes(f)),
    ...have.filter((f) => !want.includes(f)),
  ]);
  for (const f of want) {
    if (
      !drift.has(f) &&
      !readFileSync(path.join(from, f)).equals(readFileSync(path.join(to, f)))
    )
      drift.add(f);
  }
  return [...drift].sort();
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.argv.includes("--check")) {
    const drift = vendorDrift();
    if (drift.length > 0) {
      console.error(
        `dist/coordinator differs from packages/coordinator: ${drift.join(", ")}`,
      );
      process.exitCode = 1;
    }
  } else {
    console.log(
      `vendored the coordinator client into ${path.relative(PKG, vendorCoordinator())}`,
    );
  }
}
