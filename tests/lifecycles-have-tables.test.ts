import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { ROOT } from "./helpers/repository.ts";

/**
 * Every lifecycle has its table. A source file that calls
 * `defineLifecycle(` must have a test file beside the suites, named `<base>-lifecycle.test.*` or
 * `<base>.test.*` (`<base>` = the lifecycle file's own name without its extension), that calls
 * `expectTable(`: the test that decides EVERY (state, event) pair, so a state or an event added
 * without deciding its pairs fails the build.
 *
 * With no lifecycle yet the scan finds nothing and passes; the fixture tests below prove it can fail.
 */

const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const TEST = /\.test\.(?:[cm]?[jt]sx?)$/;
const SKIP = new Set([
  "node_modules",
  "dist",
  "build",
  "web-build",
  ".git",
  ".claude",
  ".local",
  "coverage",
]);

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      SKIP.has(e.name)
        ? []
        : e.isDirectory()
          ? walk(path.join(dir, e.name))
          : [path.join(dir, e.name)],
    );
}

/** The directories whose files may define a lifecycle: tracked source, not tests. */
function sourceDirs(root: string): string[] {
  const packages = path.join(root, "packages");
  const perPackage = fs.existsSync(packages)
    ? fs
        .readdirSync(packages, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(packages, e.name, "src"))
    : [];
  return [
    path.join(root, "apps", "gateway", "src"),
    path.join(root, "apps", "client", "src"),
    ...perPackage,
  ];
}

/** Comments out, so a doc mention of `defineLifecycle(` is not a definition. */
function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\w"'`])\/\/.*$/gm, "$1");
}

/** A call, not the kit's own declaration (`function defineLifecycle(`). */
export function definesLifecycle(text: string): boolean {
  return /(?<![\w$.])(?<!function\s)defineLifecycle\s*\(/.test(
    withoutComments(text),
  );
}

export interface Gap {
  file: string;
  reason: string;
}

export function findGaps(root: string): Gap[] {
  const lifecycles = sourceDirs(root)
    .flatMap(walk)
    .filter((f) => SOURCE.test(f) && !TEST.test(f))
    .filter((f) => definesLifecycle(fs.readFileSync(f, "utf8")));
  if (lifecycles.length === 0) return [];

  const tests = ["apps", "packages", "tests"]
    .flatMap((d) => walk(path.join(root, d)))
    .filter((f) => TEST.test(f));

  return lifecycles.flatMap((file) => {
    const rel = path.relative(root, file);
    const base = path.basename(file).replace(/\.[^.]+$/, "");
    const candidates = tests.filter((t) => {
      const name = path.basename(t);
      return (
        name.startsWith(`${base}-lifecycle.test.`) ||
        name.startsWith(`${base}.test.`)
      );
    });
    if (candidates.length === 0) {
      return [
        {
          file: rel,
          reason: `defines a lifecycle but no ${base}-lifecycle.test.* exists`,
        },
      ];
    }
    const withTable = candidates.some((t) =>
      /(?<![\w$.])expectTable\s*\(/.test(
        withoutComments(fs.readFileSync(t, "utf8")),
      ),
    );
    return withTable
      ? []
      : [
          {
            file: rel,
            reason: `${candidates.map((c) => path.relative(root, c)).join(", ")} never calls expectTable(`,
          },
        ];
  });
}

describe("every lifecycle has its table test", () => {
  it("the repository passes (vacuously until a lifecycle lands)", () => {
    assert.deepEqual(findGaps(ROOT), []);
  });
});

describe("the guard fails on a lifecycle without a table (break, then fix)", () => {
  let root: string;
  const put = (rel: string, text: string) => {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  };

  beforeEach(() => {
    root = tempDir("lifecycles-guard-");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const lifecycle = `import { defineLifecycle } from "@clankerlabs/common/core";
export const lamp = defineLifecycle({ name: "lamp", initial: "a", events: [], states: { a: { terminal: true } } });
`;

  it("passes when nothing defines a lifecycle, and ignores the kit's own declaration and prose", () => {
    put(
      "packages/common/src/core/lifecycle.ts",
      "/** `defineLifecycle(spec)` */\nexport function defineLifecycle(spec) { return spec; }\n// defineLifecycle(x)\n",
    );
    put("apps/gateway/src/other.ts", "export const x = 1;\n");
    assert.deepEqual(findGaps(root), []);
  });

  it("fails on a lifecycle with no test at all", () => {
    put("apps/gateway/src/lamp.ts", lifecycle);
    assert.deepEqual(findGaps(root), [
      {
        file: path.join("apps", "gateway", "src", "lamp.ts"),
        reason: "defines a lifecycle but no lamp-lifecycle.test.* exists",
      },
    ]);
  });

  it("fails on a test of that name that never calls expectTable", () => {
    put("apps/gateway/src/lamp.ts", lifecycle);
    put(
      "apps/gateway/test/lamp-lifecycle.test.ts",
      "// expectTable(lamp, {})\nit('x', () => {});\n",
    );
    const gaps = findGaps(root);
    assert.equal(gaps.length, 1);
    assert.match(gaps[0]!.reason, /never calls expectTable\(/);
  });

  it("passes once a <base>-lifecycle.test.* calls expectTable", () => {
    put("apps/gateway/src/lamp.ts", lifecycle);
    put(
      "apps/gateway/test/lamp-lifecycle.test.ts",
      "import { expectTable } from '@clankerlabs/common/core/lifecycle-test';\nexpectTable(lamp, {});\n",
    );
    assert.deepEqual(findGaps(root), []);
  });

  it("accepts the lifecycle's own <base>.test.* when it calls expectTable", () => {
    put("apps/client/src/lib/lamp.ts", lifecycle);
    put(
      "apps/client/src/lib/lamp.test.ts",
      "import { expectTable } from '@clankerlabs/common/core/lifecycle-test';\nexpectTable(lamp, {});\n",
    );
    assert.deepEqual(findGaps(root), []);
  });

  it("scans every package's src", () => {
    put("packages/orchestrator/src/host/lamp.ts", lifecycle);
    assert.deepEqual(
      findGaps(root).map((g) => g.file),
      [path.join("packages", "orchestrator", "src", "host", "lamp.ts")],
    );
  });
});
