import * as fs from "node:fs";
import * as path from "node:path";
import { GENERATED_SCHEMAS } from "../src/schema/json-schema.ts";

/**
 * `pnpm run schema:generate` writes every generated JSON Schema under
 * `schemas/` at the repo root (`factory-fleet.v1.json` for the fleet file);
 * `pnpm run check:schema` (CI)
 * exits 1 when any committed file differs from what the zod schema
 * generates now. The test in test/json-schema.test.ts asserts the same
 * thing, so a stale file fails both `pnpm test` and the dedicated check —
 * whichever a contributor runs.
 */
const DIR = path.resolve(import.meta.dirname, "..", "..", "..", "schemas");
const mode = process.argv[2];
let stale = false;

for (const [name, render] of Object.entries(GENERATED_SCHEMAS)) {
  const out = path.join(DIR, name);
  const text = render();
  if (mode === "--write") {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(out, text);
    process.stdout.write(`wrote ${out}\n`);
  } else if (mode === "--check") {
    const current = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
    if (current === text) {
      process.stdout.write(`${out} is up to date\n`);
    } else {
      process.stderr.write(
        `${out} is stale — run \`pnpm run schema:generate\` in packages/orchestrator and commit the result\n`,
      );
      stale = true;
    }
  } else {
    process.stdout.write(text);
  }
}
if (stale) process.exit(1);
