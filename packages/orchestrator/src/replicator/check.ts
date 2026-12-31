#!/usr/bin/env node
// The gate an exported tree passes before anything is published.
//
//   hq replicator check <dir> [--source <repo>] [--manifest <file>] [--target-owner <account>] [--allow-value <literal>]...
//                             [--run [--keep-going] [--checked-tree <id>]] [--write-tree <file>]
//                             [--all] [--json <file>]
//
// Reads every text file the copy carries (code, tests, fixtures, docs and examples) and refuses, each
// finding naming its rule, the file and the line, and never the text it matched:
//   - a name of this repository the copy must not carry: its organisation, repositories, domains, hosts,
//     stores, accounts and logins and the sister project, DERIVED from the source's own files
//     (`lib/deny.ts`), found in any case and any way of writing (an escaped dot, a dash, an underscore,
//     a space, a URL, a label, a JSON key);
//   - the shape of a credential (`lib/tokens.ts`);
//   - a pointer to a path the copy lacks (`lib/pointers.ts`);
//   - the shapes of narrative: a plan id, a dated owner note, the story of an incident (`lib/shapes.ts`);
//     their severity is `gate.shapes` of replicas/hq.json ("warn" or "error");
//   - a remote `uses:` that is not a 40-character SHA, a file of this deployment carried into the copy, a
//     missing source marker, a missing replica.json, and a link that leaves the copy.
// `gate.allow` of the manifest holds the only exceptions: one file, one rule, one reason each; an entry
// that matches nothing is itself a finding.
// `--allow-value <literal>` (repeatable) lifts one declared deployment value of this target (a domain, a
// project name): exactly that literal, wherever the copy writes it, and nothing else. A value is declared for
// ONE target (its `values` in the source's `replicas` entry), so the same text in a copy for any other
// target, given another set of values or none, is a finding as before.
// `--source` is the repository the copy was exported from (default: the one the working directory is in);
// `--manifest` is the manifest of the replica it was exported for, a path in the source (default: replicas/hq.json).
// `--run` then installs the copy's lockfiles and runs every check the copy has (`runSteps`: what its own
// `pnpm run verify` runs for the folders it carries), which must pass on the copy alone. `--keep-going`
// runs every step and reports each red one. `--write-tree` writes the id of the copy's git tree (every path,
// mode and byte) once all of it passed, and `--run --checked-tree <id>` leaves the copy's own checks out when
// the copy is that very tree: a release that checked it once does not check it again. The leak gate always
// runs. Plain Node, no dependency.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkCopy, runCopy, scanNames, summarize } from "./lib/check.ts";
import { sourceRoot } from "./lib/config.ts";
import { treeOf } from "./lib/tree.ts";

const USAGE =
  "usage: hq replicator check <dir> [--source <repo>] [--manifest <file>] [--target-owner <account>] [--allow-value <literal>]... [--run [--keep-going] [--checked-tree <id>]] [--write-tree <file>] [--all] [--json <file>]";

if (process.argv[2] === "--names") {
  // hq replicator check --names <source> <classes|all>, a JSON array of file paths on stdin: the
  // names found in those files, as JSON. The list travels on stdin because a tree has more paths than a
  // command line holds.
  const [, , , source, classes] = process.argv;
  if (!source || !classes)
    throw new Error("--names needs the source and its classes, or all");
  const files = JSON.parse(readFileSync(0, "utf8"));
  console.log(
    JSON.stringify(
      scanNames(files, {
        source,
        classes: classes === "all" ? undefined : classes.split(","),
      }),
    ),
  );
} else {
  const text = { type: "string" } as const;
  const flag = { type: "boolean", default: false } as const;
  const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      source: text,
      manifest: text,
      "target-owner": text,
      "allow-value": { type: "string", multiple: true, default: [] },
      run: flag,
      "keep-going": flag,
      "checked-tree": text,
      "write-tree": text,
      all: flag,
      json: text,
    },
  });
  const [dir] = positionals;
  if (!dir) throw new Error(USAGE);
  const { all, json, "write-tree": writeTree } = args;
  const targetOwner = args["target-owner"];
  if (
    targetOwner !== undefined &&
    !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(targetOwner)
  )
    throw new Error("--target-owner needs an account name");
  const checkedTree = args["checked-tree"];
  if (checkedTree && !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(checkedTree))
    throw new Error("--checked-tree needs the id of a git tree");
  const t0 = Date.now();
  const findings = checkCopy(dir, {
    source: args.source ?? sourceRoot(),
    manifest: args.manifest,
    targetOwner,
    allowValues: args["allow-value"],
  });
  const errors = findings.filter((f) => f.severity === "error");
  const warnings = findings.filter((f) => f.severity !== "error");
  for (const f of errors)
    console.error(
      `::error file=${f.path}${f.line ? `,line=${f.line}` : ""}::${f.rule}${f.detail ? ` (${f.detail})` : ""}`,
    );
  if (all)
    for (const f of warnings)
      console.error(
        `::warning file=${f.path}${f.line ? `,line=${f.line}` : ""}::${f.rule}`,
      );
  if (findings.length) {
    console.error(
      `\ncheck: findings by rule (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
    for (const s of summarize(findings)) {
      console.error(
        `  ${s.severity === "error" ? "error" : "warn "}  ${String(s.hits).padStart(5)} hit(s) in ${String(s.files.size).padStart(4)} file(s)  ${s.id}: ${s.rule}`,
      );
      if (s.severity !== "error" && !all)
        for (const [file, hits] of [...s.files]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5))
          console.error(`           ${file} (${hits})`);
    }
    if (!all && warnings.length)
      console.error("check: --all lists every warning with its line");
  }
  if (json)
    writeFileSync(
      json,
      JSON.stringify(
        findings.map(({ id, severity, path: p, line }) => ({
          id,
          severity,
          path: p,
          line,
        })),
        null,
        1,
      ) + "\n",
    );
  if (errors.length) {
    console.error(`check: ${errors.length} finding(s); nothing is published`);
    process.exit(1);
  }
  console.log(
    warnings.length
      ? `check: static gate passed with ${warnings.length} warning(s)`
      : "check: static gate passed",
  );
  // Before the checks: they install packages into the folder.
  const tree = writeTree || checkedTree ? treeOf(dir) : undefined;
  if (args.run && checkedTree && tree === checkedTree) {
    console.log(
      `check: this very tree (${tree}) already passed its own checks`,
    );
  } else if (args.run) {
    const red = runCopy(dir, { keepGoing: args["keep-going"] });
    if (red.length) {
      console.error(`check: the copy fails its own checks: ${red.join("; ")}`);
      process.exit(1);
    }
    console.log("check: the copy passes its own checks");
  }
  if (writeTree) writeFileSync(writeTree, `${tree}\n`);
}
