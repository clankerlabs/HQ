import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The shell-credential scan (varlock) is wired in the pre-commit hook and in `pnpm run verify`. It reads
 * `.env.schema` for the NAMES whose values it looks for, so the schema must hold names only and both
 * places must keep calling it.
 */
const ROOT = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");

describe("shell-credential scan wiring", () => {
  it("the schema names credentials and holds no value", () => {
    const assignments = read(".env.schema")
      .split("\n")
      .filter((l) => /^[A-Z0-9_]+=/.test(l));
    expect(assignments.length).toBeGreaterThan(5);
    for (const l of assignments) expect(l).toMatch(/^[A-Z0-9_]+=$/);
  });

  it("the schema names every credential the host templates read from the shell", () => {
    const names = read(".env.schema");
    for (const n of [
      "REPLICATOR_STATE_TOKEN",
      "HCLOUD_TOKEN",
      "CLOUDFLARE_API_TOKEN",
    ])
      expect(names).toMatch(new RegExp(`^${n}=$`, "m"));
  });

  it("the commit hook scans the staged files", () => {
    expect(read(".husky/pre-commit")).toMatch(/varlock scan --staged/);
  });

  it("verify runs the scan", () => {
    expect(JSON.parse(read("package.json")).scripts["scan:secrets"]).toMatch(
      /varlock scan/,
    );
    expect(read("scripts/verify.mjs")).toMatch(/scan:secrets/);
  });
});
