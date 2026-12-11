/**
 * The pod coordinates through this repository's own gateway (apps/gateway/,
 * the `coordinator` CLI and its `gateway` MCP server) and NOTHING else. The tool
 * an earlier image configured, and an earlier name of the CLI, are named nowhere in this repository, this test
 * included: it knows that name only as a digest, and fails when any word of
 * any tracked file (or of its path) has that digest. The digest is not a
 * secret; it is here so the name itself is not.
 *
 * The boot cleanup that removes a retired tool from a pod is still in the
 * image (images/entrypoint.sh: drop_retired_tools) with an empty list
 * (images/workspace/retired.json); its tests use a made-up name
 * (packages/orchestrator/test/fixtures/entrypoint/retired/retired.json).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { trackedFiles } from "./helpers/tracked-files";

const ROOT = path.resolve(__dirname, "..");
const RETIRED_DIGESTS = new Set([
  "66ef9f31839a0ce9d814381a52f0c78fc8c2829e41e81eed01dfba75ba887cf4",
  "1f0fab756a0107a5d29757ef209b006f6e15d9380b835e0cd85a9067ea25fb1b",
]);

const digest = (word: string): string =>
  crypto.createHash("sha256").update(word).digest("hex");

/** Every distinct lower-case word of a text: runs of letters and digits. */
function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
  );
}

/** The words of a text whose digest is one of `digests`. */
function named(text: string, digests: Set<string>, seen: Map<string, boolean>) {
  const hits: string[] = [];
  for (const w of words(text)) {
    let hit = seen.get(w);
    if (hit === undefined) {
      hit = digests.has(digest(w));
      seen.set(w, hit);
    }
    if (hit) hits.push(w);
  }
  return hits;
}

describe("the retired coordination tool is named nowhere", () => {
  it("the guard finds a word by its digest (shown with a made-up name)", () => {
    const made = new Set([digest("oldtool")]);
    const seen = new Map<string, boolean>();
    expect(named('"OLDTOOL_SPACE": "x", oldtool-board', made, seen)).toEqual([
      "oldtool",
    ]);
    expect(named("nothing here", made, seen)).toEqual([]);
  });

  it("no tracked file's path or content names it", () => {
    const files = trackedFiles(ROOT);
    // A scan of nothing would pass: the tree is known to hold this very file.
    expect(files).toContain("tests/no-retired-tools.test.ts");
    const seen = new Map<string, boolean>();
    const hits: string[] = [];
    for (const f of files) {
      if (named(f, RETIRED_DIGESTS, seen).length) hits.push(`${f} (path)`);
      const abs = path.join(ROOT, f);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue; // deleted in the working tree
      }
      if (st.isSymbolicLink()) {
        if (named(fs.readlinkSync(abs), RETIRED_DIGESTS, seen).length)
          hits.push(`${f} (link target)`);
        continue;
      }
      if (!st.isFile() || st.size > 2_000_000) continue;
      if (named(fs.readFileSync(abs, "utf8"), RETIRED_DIGESTS, seen).length)
        hits.push(f);
    }
    expect(hits).toEqual([]);
  });

  it("the image retires nothing today: its list is empty", () => {
    const retired = JSON.parse(
      fs.readFileSync(path.join(ROOT, "images/workspace/retired.json"), "utf8"),
    ) as { mcpServers: string[]; skills: string[] };
    expect(retired.mcpServers).toEqual([]);
    expect(retired.skills).toEqual([]);
  });
});
