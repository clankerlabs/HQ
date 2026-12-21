// The leak gate's settings: the `gate` block of the source's export manifest.
//   shapes  "warn" | "error": the severity of the narrative rules (plan ids, dated owner notes, incident
//           narration). "warn" while the files are being cleaned, "error" after.
//   allow   [{ path, rule, reason }]: the only exceptions, one file and one rule each. A positive rule
//           (`positive.mjs`: an email, a public address, a hex id, a random literal, a tailnet or database
//           host) is lifted for one literal, named by `value` or by the `sha256` of it, in every file or in the
//           `path` / `paths` given.
//   rewritten [{ token, reason }]: the names of the deployment the export's reviewed rewrites may change
//           inside a longer token (`app.example.net`), each one a whole token.
//   binaries [{ path, sha256, reason }]: the only files of the copy that are not text. A file that is not text and
//           not listed, or listed with other bytes, is refused; the text a listed one holds is read all the same.
//   acknowledged [{ path, reason }] (a key of the manifest, beside `gate`): the files, or narrow globs, that
//           the copy carries and the previous release's copy did not. Present means enforced.
// Plain Node, no dependency, no `import.meta`.
import { readFileSync } from "node:fs";
import path from "node:path";

/** The export manifest of the replica this engine publishes (a path in the source's tree). */
export const MANIFEST_FILE = "replicas/hq.json";
/** Who a copy of the engine is (`replica.json`): the source has one, and so does every copy. */
export const REPLICA_FILE = "replica.json";
/** The folder of the replica's templates: what the copy has its own of. */
export const TEMPLATES_DIR = "replicas/hq/public";
/** Where a copy records the release it was exported from. */
export const SOURCE_MARKER = ".replica/source.json";

/**
 * The manifest of the source (null when it has none) and the gate's settings in it. `manifestFile` is the
 * path of the manifest in the source (default: this repository's own): a copy that exports copies of its
 * own names the manifest of that replica, and `manifestFile` of the answer says which was read.
 */
export function readGateConfig(source, manifestFile = MANIFEST_FILE) {
  let manifest = null;
  try {
    manifest = JSON.parse(
      readFileSync(path.join(source, manifestFile), "utf8"),
    );
  } catch {
    // a source without a manifest has no settings: every shape is an error
  }
  const gate = manifest?.gate ?? {};
  return {
    manifest,
    manifestFile,
    shapes: gate.shapes === "warn" ? "warn" : "error",
    allow: Array.isArray(gate.allow) ? gate.allow : [],
    binaries: Array.isArray(gate.binaries) ? gate.binaries : [],
    rewritten: Array.isArray(gate.rewritten) ? gate.rewritten : [],
  };
}
