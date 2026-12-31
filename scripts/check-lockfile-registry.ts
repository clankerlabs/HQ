#!/usr/bin/env node

/**
 * Every package in every committed pnpm-lock.yaml must come from the public npm
 * registry.
 *
 * A dependency added on a machine behind a private registry or a package proxy
 * records that host in the lockfile. A CI runner cannot reach it:
 * `pnpm install --frozen-lockfile` then hangs until the fetch timeout and dies with
 * a network error that names neither the package nor the cause.
 *
 * pnpm writes no URL for a package of the default registry (only its integrity),
 * and a `tarball:` for anything fetched from somewhere else, so the check is: no
 * `tarball:` outside the public registry. A git, a file or a link dependency is
 * deliberate and is not a registry fetch.
 *
 * It finds the lockfiles itself: the root's and every standalone unit's (a unit with
 * its own workspace file and lockfile), walking the tree and skipping what is
 * installed, built or checked out from elsewhere. The root's must exist.
 *
 * MANAGED by the repository standard: the same bytes in every repository.
 * Cheap by design: a few file reads, no network.
 */

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const PUBLIC = "https://registry.npmjs.org/";
const LOCKFILE = "pnpm-lock.yaml";
const SKIP = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".factory",
  ".toolkit",
  ".local",
  ".expo",
  ".astro",
  "vendor",
]);

function findLockfiles(dir: string, out: string[] = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) findLockfiles(path.join(dir, entry.name), out);
    } else if (entry.name === LOCKFILE) out.push(path.join(dir, entry.name));
  }
  return out;
}

const lockfiles = findLockfiles(ROOT).sort();
let failed = false;
if (!lockfiles.includes(path.join(ROOT, LOCKFILE))) {
  console.error(
    `[lockfile-registry] ${LOCKFILE} is missing at the root — every package here commits its lockfile`,
  );
  failed = true;
}
for (const file of lockfiles) {
  const rel = path.relative(ROOT, file);
  const text = fs.readFileSync(file, "utf8");
  // The `packages:` section: one `name@version:` key per package, its `resolution`
  // on the line below.
  const start = text.indexOf("\npackages:\n");
  const end = text.indexOf("\nsnapshots:\n");
  const section = start < 0 ? "" : text.slice(start, end < 0 ? undefined : end);
  const offenders: string[] = [];
  let count = 0;
  let name = "";
  for (const line of section.split("\n")) {
    const key = /^ {2}(\S.*):\s*$/.exec(line);
    if (key) {
      name = key[1]!.replace(/^'|'$/g, "");
      continue;
    }
    const res = /^ {4}resolution: \{(.*)\}\s*$/.exec(line);
    if (!res) continue;
    count++;
    const tarball = /(?:^|, )tarball: ([^,}]+)/.exec(res[1]!)?.[1];
    if (!tarball || tarball.startsWith(PUBLIC)) continue;
    // git: and file: specifiers are deliberate and not registry fetches.
    if (/^(git\+|file:|link:)/.test(tarball)) continue;
    offenders.push(`${name} -> ${tarball}`);
  }
  if (count === 0) {
    failed = true;
    console.error(
      `[lockfile-registry] ${rel} lists no package: the file is not a pnpm lockfile this check can read`,
    );
    continue;
  }
  if (offenders.length > 0) {
    failed = true;
    console.error(
      `${rel} has ${offenders.length} dependency(ies) resolving off the public registry.\n` +
        `pnpm install --frozen-lockfile cannot reach these from a CI runner and will hang until the fetch timeout.\n\n  ` +
        offenders.slice(0, 15).join("\n  ") +
        (offenders.length > 15
          ? `\n  … and ${offenders.length - 15} more`
          : "") +
        `\n\nFix: reinstall them against ${PUBLIC} (no private registry configured) and recommit the lockfile.`,
    );
    continue;
  }
  console.log(
    `[lockfile-registry] ${rel}: ${count} resolved dependencies, all on the public registry`,
  );
}

process.exit(failed ? 1 : 0);
