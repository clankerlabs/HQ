// The leak gate's settings: the `gate` block of the source's export manifest.
//   shapes  "warn" | "error": the severity of the narrative rules (plan ids, dated owner notes, incident
//           narration). "warn" while the files are being cleaned, "error" after.
//   allow   [{ path, rule, reason }]: the only exceptions, one file and one rule each. A positive rule
//           (`positive.ts`: an email, a public address, a hex id, a random literal, a tailnet or database
//           host) is lifted for one literal, named by `value` or by the `sha256` of it, in every file or in the
//           `path` / `paths` given.
//   rewritten [{ token, reason }]: the names of the deployment the export's reviewed rewrites may change
//           inside a longer token (`app.example.net`), each one a whole token.
//   binaries [{ path, sha256, reason }]: the only files of the copy that are not text. A file that is not text and
//           not listed, or listed with other bytes, is refused; the text a listed one holds is read all the same.
//   acknowledged [{ path, reason }] (a key of the manifest, beside `gate`): the files, or narrow globs, that
//           the copy carries and the previous release's copy did not. Present means enforced.
// Plain Node, no dependency, no `import.meta`.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type {
  AllowEntry,
  BinaryEntry,
  GateSettings,
  Manifest,
} from "./classify.ts";

/** The export manifest of the replica this engine publishes (a path in the source's tree). */
export const MANIFEST_FILE = "replicas/hq.json";
/** Who a copy of the engine is (`replica.json`): the source has one, and so does every copy. */
export const REPLICA_FILE = "replica.json";
/** What `replica.json` says of who a tree is. */
export interface Replica {
  ownerName?: string;
  engineRepository?: string;
  imageNamespace?: string;
  docsUrl?: string;
  schemaBase?: string;
  defaultApiOrigin?: string;
  /** The public names of the project; only the source declares them. */
  brand?: { name?: string; package?: string };
  /** The folders of the standard sets. */
  standardSets?: string[];
}

/** The replica file of the tree at `root`; a tree without a readable one says nothing of itself. */
export function readReplica(root: string): Replica {
  try {
    return JSON.parse(
      readFileSync(path.join(root, REPLICA_FILE), "utf8"),
    ) as Replica;
  } catch {
    return {};
  }
}

/** The repository the working directory is in, or the directory itself when git does not know it. */
export function sourceRoot(): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return process.cwd();
  }
}

/** Where a copy records the release it was exported from. */
export const SOURCE_MARKER = ".replica/source.json";

export interface GateConfig {
  manifest: Manifest | null;
  manifestFile: string;
  shapes: GateSettings["shapes"];
  allow: AllowEntry[];
  binaries: BinaryEntry[];
}

/**
 * The manifest of the source (null when it has none) and the gate's settings in it. `manifestFile` is the
 * path of the manifest in the source (default: this repository's own): a copy that exports copies of its
 * own names the manifest of that replica, and `manifestFile` of the answer says which was read.
 */
export function readGateConfig(
  source: string,
  manifestFile = MANIFEST_FILE,
): GateConfig {
  let manifest: Manifest | null = null;
  try {
    manifest = JSON.parse(
      readFileSync(path.join(source, manifestFile), "utf8"),
    ) as Manifest;
  } catch {
    // a source without a manifest has no settings: every shape is an error
  }
  const gate = manifest?.gate;
  return {
    manifest,
    manifestFile,
    shapes: gate?.shapes ?? "error",
    allow: gate?.allow ?? [],
    binaries: gate?.binaries ?? [],
  };
}
