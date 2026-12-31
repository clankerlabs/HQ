#!/usr/bin/env node
// Writes the release notes of one tag: the conventional commit subjects since the previous release tag
// that opted in (`public:` after the colon of the subject, or a `Public: yes` trailer), as `- subject`
// lines, for `hq replicator publish --notes`. A commit that did not opt in is counted and never shown; a
// release with no subject that opted in is written as "Maintenance and fixes." by the commit message and
// the changelog, and the notes file is empty.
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
import { parseArgs } from "node:util";
import {
  commitEntries,
  denyFor,
  noteList,
  previousTag,
  releaseTags,
  selectSubjects,
} from "./lib/notes.ts";

const text = { type: "string" } as const;
const { values: args } = parseArgs({
  options: {
    tag: text,
    rev: text,
    owner: text,
    manifest: text,
    out: text,
    "allow-value": { type: "string", multiple: true, default: [] },
  },
});
const { tag, out } = args;
if (!tag || !out) throw new Error("notes needs --tag and --out");
const cwd = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const previous = previousTag(tag, releaseTags(cwd));
const subjects = commitEntries(cwd, previous, args.rev ?? tag);
const { kept, dropped } = selectSubjects(
  subjects,
  denyFor({
    owner: args.owner,
    allowValues: args["allow-value"],
    manifestFile: args.manifest,
  }),
);
writeFileSync(out, kept.length ? `${noteList(kept)}\n` : "");
console.log(
  JSON.stringify({
    tag,
    since: previous,
    commits: subjects.length,
    kept: kept.length,
    dropped,
  }),
);
