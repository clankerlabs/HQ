import * as fs from "node:fs";
import * as path from "node:path";
import { renderConverge } from "../src/host/converge.ts";
import { readHostFiles } from "../src/host/files.ts";
import { loadSpec } from "../test/helpers/specs.ts";

/**
 * The converge of the vendor-free example host, written to a file so it can be parsed and inspected:
 *
 *   node scripts/render-vendor-free.ts <out.sh>
 *
 * It is `renderConverge` for the shipped vendor-free example host
 * (`examples/.hq/hosts/vendor-free.yml`) with the committed host files, so what is
 * checked is the script the engine would send to such a host.
 */
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function main(): void {
  const out = process.argv[2];
  if (!out) throw new Error("usage: render-vendor-free.ts <out.sh>");
  const spec = loadSpec(
    path.join(ROOT, "examples", ".hq", "hosts", "vendor-free.yml"),
  );
  fs.writeFileSync(
    path.resolve(out),
    renderConverge({ spec, ...readHostFiles(ROOT) }),
  );
}

main();
