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
import { parseArgs } from "node:util";
import { denyFor } from "./lib/notes.ts";
import { publish } from "./lib/publish.ts";

const text = { type: "string" } as const;
const { values: args } = parseArgs({
  options: {
    dir: text,
    tag: text,
    remote: text,
    mode: text,
    notes: text,
    owner: text,
    manifest: text,
    "allow-value": { type: "string", multiple: true, default: [] },
    "dry-run": { type: "boolean", default: false },
  },
});
const { dir, tag, remote, mode = "push", notes } = args;
if (!dir || !tag || !remote)
  throw new Error("publish needs --dir, --tag and --remote");
if (mode !== "push" && mode !== "branch")
  throw new Error(`--mode is push or branch: ${mode}`);
if (notes && !existsSync(notes))
  throw new Error(
    `--notes is a file of release notes, not text; no such file: ${notes}`,
  );
const result = publish({
  dir,
  tag,
  remote,
  mode,
  notes: notes ? readFileSync(notes, "utf8") : undefined,
  dryRun: args["dry-run"],
  // The source identities the gate refuses, minus the target owner's own name when `--owner` names it and
  // the literals the target declares.
  deny: denyFor({
    owner: args.owner,
    allowValues: args["allow-value"],
    manifestFile: args.manifest,
  }),
});
console.log(JSON.stringify(result, null, 2));
