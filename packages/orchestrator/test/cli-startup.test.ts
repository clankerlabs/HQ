import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { ENGINE_VERSION } from "../src/replica/engine-range.ts";

/**
 * `help` and `version` answer from the verb table alone: the handlers load lazily, so neither
 * pulls in the cloud SDKs or the schema and YAML libraries. A child node runs the CLI the way
 * `bin/orchestrator.js` does and reports every module it loaded.
 */

const PACKAGE = path.resolve(import.meta.dirname, "..");
const HEAVY = ["@pulumi/pulumi", "esbuild", "yaml", "zod"];

function startup(verb: string): {
  code: number;
  out: string;
  modules: string[];
} {
  const script = `
    import { registerHooks } from "node:module";
    const modules = [];
    registerHooks({
      resolve(specifier, context, next) {
        const found = next(specifier, context);
        modules.push(found.url);
        return found;
      },
    });
    const { run } = await import(${JSON.stringify(path.join(PACKAGE, "src", "cli.ts"))});
    const out = [];
    const io = { out: (s) => out.push(s), err: (s) => out.push(s), env: {} };
    const code = await run([${JSON.stringify(verb)}], io);
    process.stdout.write(JSON.stringify({ code, out: out.join("\\n"), modules }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: PACKAGE,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as {
    code: number;
    out: string;
    modules: string[];
  };
}

const packageOf = (file: string): string | undefined => {
  const m = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(
    file.split(path.sep).join("/"),
  );
  return m?.[1];
};

describe("the engine's startup", () => {
  for (const verb of ["help", "version"])
    it(`\`${verb}\` loads no cloud SDK, schema or YAML library`, () => {
      const r = startup(verb);
      assert.equal(r.code, 0);
      const loaded = new Set(
        r.modules.map(packageOf).filter((p) => p !== undefined),
      );
      for (const heavy of HEAVY) assert.ok(!loaded.has(heavy));
    });

  it("`version` prints the engine's version", () => {
    assert.equal(
      startup("version").out.trim(),
      `orchestrator ${ENGINE_VERSION}`,
    );
  });

  it("names the package a module path belongs to, scoped and under .pnpm", () => {
    assert.equal(
      packageOf("/x/node_modules/@pulumi/pulumi/index.js"),
      "@pulumi/pulumi",
    );
    assert.equal(
      packageOf("/x/node_modules/.pnpm/zod@3/node_modules/zod/lib/index.js"),
      "zod",
    );
  });
});
