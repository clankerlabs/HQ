#!/usr/bin/env node
// Writes the release notes of one tag: the conventional commit subjects since the previous release tag,
// as `- subject` lines, for `hq replicator publish --notes`.
//
//   hq replicator notes --tag <tag> [--rev <commit>] [--owner <account>] [--allow-value <literal>]... \
//        [--manifest <file>] --out <file>
//
// Run it in a clone that holds the tags (fetch-depth 0). `--rev` defaults to the tag. With `--owner`, the
// source identities that name that account are allowed (a copy published into the source organisation);
// every other one drops the subject that carries it. Prints what was kept and, by reason, what was left
// out, never the text of a dropped subject. `--allow-value` (repeatable) also allows a literal the target
// declares, as in `hq replicator check`; `--manifest` names the manifest of the replica, as there. Plain Node 22, no dependency.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  commitSubjects,
  denyFor,
  noteList,
  previousTag,
  releaseTags,
  selectSubjects,
} from "./lib/notes.mjs";

function parseArgs(argv) {
  const args = { allowValues: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!k.startsWith("--")) throw new Error(`unexpected argument ${k}`);
    if (k === "--allow-value") args.allowValues.push(argv[i + 1]);
    else args[k.slice(2)] = argv[i + 1];
  }
  return args;
}

const a = parseArgs(process.argv.slice(2));
for (const k of ["tag", "out"]) if (!a[k]) throw new Error(`missing --${k}`);
const cwd = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const previous = previousTag(a.tag, releaseTags(cwd));
const subjects = commitSubjects(cwd, previous, a.rev ?? a.tag);
const { kept, dropped } = selectSubjects(
  subjects,
  await denyFor(a.owner, undefined, a.allowValues, a.manifest),
);
writeFileSync(a.out, kept.length ? `${noteList(kept)}\n` : "");
console.log(
  JSON.stringify({
    tag: a.tag,
    since: previous,
    commits: subjects.length,
    kept: kept.length,
    dropped,
  }),
);
