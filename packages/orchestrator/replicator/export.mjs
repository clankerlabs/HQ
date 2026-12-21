#!/usr/bin/env node
// Exports one release of this repository as the public copy's tree.
//
//   hq replicator export --rev <tag or commit> --owner <owner> [--owner-name <display name>] \
//        --api-origin <https origin> [--value <key>=<literal>]... [--manifest <file>] --out <dir>
//
// Everything is read from the revision with `git`, never from the working tree, so the same revision
// and owner give the same bytes (the tree's hash is printed). The manifest (replicas/hq.json at
// the revision) classifies every tracked file; an unclassified or stale entry stops the export, and a
// replaced file is written from its template at the revision, rendered with the owner's values.
// A tracked link (git mode 120000) is carried as a link, never as a file holding its target: it must
// point, by a relative path, at something the copy carries too.
// `--value` declares one deployment value of the target (siteDomain and pagesProject for the landing page,
// appDomain and appPagesProject for the web app, and stateAccountId with either); without them the copy
// declares no deployment. `--manifest` is the manifest of the replica, a path in the revision (default:
// replicas/hq.json).
// `.replica/source.json` records the release tag it came from and the commit's date, never a commit
// id. Plain Node 22, no dependency.
import { execFileSync } from "node:child_process";
import { exportRevision } from "./lib/export.mjs";

function parseArgs(argv) {
  const args = { value: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!k.startsWith("--")) throw new Error(`unexpected argument ${k}`);
    if (k === "--value") args.value.push(argv[i + 1] ?? "");
    else args[k.slice(2)] = argv[i + 1];
  }
  return args;
}

/** `key=literal` pairs into the declared values; a repeated key or a pair without a literal is an error. */
function declaredFrom(pairs) {
  const out = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    const key = at > 0 ? pair.slice(0, at) : "";
    if (!key || at === pair.length - 1)
      throw new Error(`--value is <key>=<literal>: ${pair}`);
    if (key in out) throw new Error(`--value ${key} is given twice`);
    out[key] = pair.slice(at + 1);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
for (const k of ["rev", "owner", "api-origin", "out"])
  if (!args[k]) throw new Error(`missing --${k}`);
const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const result = exportRevision({
  cwd: repoRoot,
  rev: args.rev,
  owner: args.owner,
  ownerName: args["owner-name"] || undefined,
  apiOrigin: args["api-origin"],
  out: args.out,
  name: args.name,
  tag: args.tag,
  declared: declaredFrom(args.value),
  ...(args.manifest ? { manifest: args.manifest } : {}),
});
// What the review found is printed beside the result: a warning never stops the export, an error already did.
for (const w of result.review.warnings) console.error(`::warning::${w}`);
const { review, ...printed } = result;
console.log(
  JSON.stringify(
    {
      ...printed,
      review: { newSince: review.newSince, newPaths: review.newPaths.length },
    },
    null,
    2,
  ),
);
