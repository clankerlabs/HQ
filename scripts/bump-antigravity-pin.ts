#!/usr/bin/env node
// Move the Antigravity CLI pin (`files.antigravity` of images/features/src/antigravity/sources.json, the
// pin file of the `antigravity` Feature) to the version Google's release manifests name now, and show
// what changes.
//
//   node scripts/bump-antigravity-pin.ts            show the change, write nothing
//   node scripts/bump-antigravity-pin.ts --write    write the pin file (that one entry, nothing else)
//   node scripts/bump-antigravity-pin.ts --verify   also download each tarball and check its SHA-512
//
// The base image installs exactly the file the pin names and checks its SHA-512 (images/features/src/antigravity/install.sh),
// so a bump is a reviewed change to one file, named in the release notes. This script is run by a
// person; no workflow calls it. It reads two small manifests (and, with --verify, the tarballs).

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
/** The image's architectures (`dpkg --print-architecture`) and the manifest platform each one is. */
type Arch = "amd64" | "arm64";
export const PLATFORMS: Record<Arch, string> = {
  amd64: "linux_amd64",
  arm64: "linux_arm64",
};
const PIN_FILE = path.join(
  "images",
  "features",
  "src",
  "antigravity",
  "sources.json",
);
const ARCHES = Object.keys(PLATFORMS) as Arch[];
type Download = { url: string; sha512: string };
type Pin = { version: string } & Record<Arch, Download>;
type Manifest = { version?: unknown; url?: unknown; sha512?: unknown };
/** The pin file: this script changes one of its entries. */
type Sources = { files: Record<string, unknown> };
/** The entry of the pin file this script owns. */
const ENTRY = "antigravity";

/** What a manifest must carry; anything else is refused rather than written into the pin. */
function entryOf(platform: string, manifest: Manifest | undefined) {
  const { version, url, sha512 } = manifest ?? {};
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version))
    throw new Error(
      `${platform}: the manifest has no exact version (${JSON.stringify(version)})`,
    );
  if (
    typeof url !== "string" ||
    !/^https:\/\/storage\.googleapis\.com\/antigravity-public\//.test(url)
  )
    throw new Error(
      `${platform}: the manifest names a download outside Google's release bucket (${JSON.stringify(url)})`,
    );
  if (typeof sha512 !== "string" || !/^[0-9a-f]{128}$/.test(sha512))
    throw new Error(
      `${platform}: the manifest has no SHA-512 (${JSON.stringify(sha512)})`,
    );
  return { version, entry: { url, sha512 } };
}

/** The pin the manifests describe: one version, one entry per architecture. Both must agree on the version. */
export function pinFromManifests(
  manifests: Partial<Record<Arch, Manifest>>,
): Pin {
  const amd64 = entryOf(PLATFORMS.amd64, manifests.amd64);
  const arm64 = entryOf(PLATFORMS.arm64, manifests.arm64);
  if (amd64.version !== arm64.version)
    throw new Error(
      `the manifests name two versions (${amd64.version} and ${arm64.version}); try again later`,
    );
  return { version: amd64.version, amd64: amd64.entry, arm64: arm64.entry };
}

/** The pin file's Antigravity entry. */
export const pinOf = (sources: Sources) => sources.files[ENTRY] as Pin;

/**
 * The pin file with `pin` as its Antigravity entry, as the file holds it: every other entry as it
 * was, the entry's own keys in a stable order, two-space indentation and a final newline.
 */
export const render = (sources: Sources, pin = pinOf(sources)) =>
  `${JSON.stringify(
    {
      ...sources,
      files: {
        ...sources.files,
        [ENTRY]: { version: pin.version, amd64: pin.amd64, arm64: pin.arm64 },
      },
    },
    null,
    2,
  )}\n`;

/** Human-readable lines for what a bump changes; empty when nothing does. */
export function describeChange(before: Pin, after: Pin) {
  const lines: string[] = [];
  if (before.version !== after.version)
    lines.push(`version: ${before.version} -> ${after.version}`);
  for (const arch of ARCHES) {
    for (const key of ["url", "sha512"] as const) {
      if (before[arch][key] !== after[arch][key])
        lines.push(
          `${arch} ${key}:\n  - ${before[arch][key]}\n  + ${after[arch][key]}`,
        );
    }
  }
  return lines;
}

/** SHA-512 of what `url` serves, streamed (the tarball is ~100 MB). */
export async function sha512Of(url: string, fetchImpl = fetch) {
  const res = await fetchImpl(url);
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
  const hash = createHash("sha512");
  for await (const chunk of res.body) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * The whole bump with its effects handed in, so a test runs it with no network and no file.
 * Returns {changed, lines, text}.
 */
export async function bump({
  readPin,
  writePin,
  fetchJson,
  download = sha512Of,
  write = false,
  verify = false,
}: {
  readPin: () => string;
  writePin: (text: string) => void;
  fetchJson: (url: string) => Promise<unknown>;
  download?: (url: string) => Promise<string>;
  write?: boolean;
  verify?: boolean;
}) {
  const sources = JSON.parse(readPin()) as Sources;
  const before = pinOf(sources);
  const manifests: Partial<Record<Arch, Manifest>> = {};
  for (const arch of ARCHES)
    manifests[arch] = (await fetchJson(
      `${MANIFEST_BASE}/${PLATFORMS[arch]}.json`,
    )) as Manifest;
  const after = pinFromManifests(manifests);
  if (verify) {
    for (const arch of ARCHES) {
      const actual = await download(after[arch].url);
      if (actual !== after[arch].sha512)
        throw new Error(
          `${arch}: the download's SHA-512 (${actual}) is not the manifest's (${after[arch].sha512}); nothing was written`,
        );
    }
  }
  const lines = describeChange(before, after);
  const text = render(sources, after);
  const changed = lines.length > 0;
  if (changed && write) writePin(text);
  return { changed, lines, text };
}

async function main(argv: string[]) {
  const flags = new Set(argv);
  const unknown = argv.filter((a) => !["--write", "--verify"].includes(a));
  if (unknown.length > 0) {
    console.error(
      `usage: bump-antigravity-pin.ts [--write] [--verify]  (unknown: ${unknown.join(" ")})`,
    );
    return 2;
  }
  const file = path.resolve(PIN_FILE);
  const fetchJson = async (url: string) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
  };
  const r = await bump({
    readPin: () => readFileSync(file, "utf8"),
    writePin: (text) => writeFileSync(file, text),
    fetchJson,
    write: flags.has("--write"),
    verify: flags.has("--verify"),
  });
  if (!r.changed) {
    console.log("the pin is already what Google's manifests name");
    return 0;
  }
  console.log(r.lines.join("\n"));
  console.log(
    flags.has("--write")
      ? `\nwrote ${PIN_FILE} (files.${ENTRY}). Name the new version in the release notes; the base-image job builds and runs it.`
      : "\nnothing written (--write writes the pin file).",
  );
  return 0;
}

// Run only as the command, never when a test imports the functions.
if (
  process.argv[1] &&
  path.basename(process.argv[1]) === "bump-antigravity-pin.ts"
) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}
