import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { read } from "./helpers/repository.ts";

/**
 * The shell-credential scan (varlock) is wired in the pre-commit hook and in `pnpm run verify`. It reads
 * `.env.schema` for the NAMES whose values it looks for, so the schema must hold names only and both
 * places must keep calling it.
 */

describe("shell-credential scan wiring", () => {
  it("the schema names credentials and holds no value", () => {
    const assignments = read(".env.schema")
      .split("\n")
      .filter((l) => /^[A-Z0-9_]+=/.test(l));
    assert.ok(assignments.length > 5);
    for (const l of assignments) assert.match(l, /^[A-Z0-9_]+=$/);
  });

  it("the schema names every credential the host templates read from the shell", () => {
    const names = read(".env.schema");
    for (const n of [
      "REPLICATOR_STATE_TOKEN",
      "HCLOUD_TOKEN",
      "CLOUDFLARE_API_TOKEN",
    ])
      assert.match(names, new RegExp(`^${n}=$`, "m"));
  });

  it("the commit hook scans the staged files", () => {
    assert.match(read(".husky/pre-commit"), /varlock scan --staged/);
  });

  it("verify runs the scan", () => {
    assert.match(
      JSON.parse(read("package.json")).scripts["scan:secrets"],
      /varlock scan/,
    );
    assert.match(read("scripts/verify.ts"), /scan:secrets/);
  });
});
