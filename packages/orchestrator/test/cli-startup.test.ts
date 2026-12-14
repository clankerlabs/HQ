import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { ENGINE_VERSION } from "../src/engine-range.js";

/**
 * `help` and `version` answer from the verb table alone: the handlers load lazily, so neither
 * pulls in the cloud SDKs or the schema and YAML libraries. A child node runs the CLI the way
 * `bin/orchestrator.js` does (tsx, the TypeScript sources) and reports every module it loaded.
 * esbuild is not in the list: tsx itself loads it to run the sources, whatever the verb.
 */

const PACKAGE = path.resolve(__dirname, "..");
const HEAVY = ["@pulumi/pulumi", "yaml", "zod"];

function startup(verb: string): {
  code: number;
  out: string;
  modules: string[];
} {
  const script = `
    require("tsx/cjs");
    const out = [];
    const io = { out: (s) => out.push(s), err: (s) => out.push(s), env: {} };
    require(${JSON.stringify(path.join(PACKAGE, "src", "cli.ts"))})
      .run([${JSON.stringify(verb)}], io)
      .then((code) => process.stdout.write(JSON.stringify({ code, out: out.join("\\n"), modules: Object.keys(require.cache) })));
  `;
  const r = spawnSync(process.execPath, ["-e", script], {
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
  it.each(["help", "version"])(
    "`%s` loads no cloud SDK, schema or YAML library",
    (verb) => {
      const r = startup(verb);
      expect(r.code).toBe(0);
      const loaded = new Set(
        r.modules.map(packageOf).filter((p) => p !== undefined),
      );
      for (const heavy of HEAVY) expect(loaded).not.toContain(heavy);
    },
  );

  it("`version` prints the engine's version", () => {
    expect(startup("version").out.trim()).toBe(
      `orchestrator ${ENGINE_VERSION}`,
    );
  });

  it("names the package a module path belongs to, scoped and under .pnpm", () => {
    expect(packageOf("/x/node_modules/@pulumi/pulumi/index.js")).toBe(
      "@pulumi/pulumi",
    );
    expect(
      packageOf("/x/node_modules/.pnpm/zod@3/node_modules/zod/lib/index.js"),
    ).toBe("zod");
  });
});
