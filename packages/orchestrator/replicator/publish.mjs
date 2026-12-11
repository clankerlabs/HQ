#!/usr/bin/env node
// Publishes one exported release to a public (or customer) repository, as one commit.
//
//   hq replicator publish --dir <export> --tag <tag> --remote <url> \
//        [--mode push|branch] [--notes <file>] [--owner <account>] [--allow-value <literal>]... \
//        [--manifest <file>] [--dry-run]
//
// push:   the target's main gets the release commit and the tag.
// branch: the release goes to `upgrade/<tag>` only; the target's main is never touched, and no pull
//         request is opened (the customer merges it).
// The commit says "release <tag>", lists the notes (`hq replicator notes` writes the file) and names the
// source tag; its release is also the newest section of the copy's CHANGELOG.md. Nothing of the source's
// commits reaches either: no message, no trailer, no commit id. Both are checked once more as whole
// texts, against the rules the notes follow and the gate's source identities, because the publisher writes
// them after the gate ran. `--owner` lifts the ones that are the target owner's own name; `--allow-value`
// (repeatable) lifts a literal the target declares, as in `hq replicator check`; `--manifest` names the
// manifest of the replica, as there.
// Idempotent: a target that already holds a commit for `<tag>` ("Source tag: <tag>") is left as it is.
// The token (CN_PUBLISH_TOKEN) reaches git through a credential helper that reads the environment; it
// is never in a URL, a config file or argv. Plain Node 22, no dependency.
import { existsSync, readFileSync } from "node:fs";
import { denyFor } from "./lib/notes.mjs";
import { publish } from "./lib/publish.mjs";

function parseArgs(argv) {
  const args = { allowValues: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--dry-run") args.dryRun = true;
    else if (k === "--allow-value") args.allowValues.push(argv[++i]);
    else if (k.startsWith("--")) args[k.slice(2)] = argv[++i];
    else throw new Error(`unexpected argument ${k}`);
  }
  return args;
}

const a = parseArgs(process.argv.slice(2));
for (const k of ["dir", "tag", "remote"])
  if (!a[k]) throw new Error(`missing --${k}`);
if (a.notes && !existsSync(a.notes))
  throw new Error(
    `--notes is a file of release notes, not text; no such file: ${a.notes}`,
  );
const notes = a.notes ? readFileSync(a.notes, "utf8") : undefined;
// The source identities the gate refuses, minus the target owner's own name when `--owner` names it and
// the literals the target declares.
const deny = await denyFor(a.owner, undefined, a.allowValues, a.manifest);
console.log(
  JSON.stringify(
    publish({
      deny,
      dir: a.dir,
      tag: a.tag,
      remote: a.remote,
      mode: a.mode,
      notes,
      dryRun: a.dryRun,
    }),
    null,
    2,
  ),
);
