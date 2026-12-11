import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Every state machine has its table. A source file that calls
 * `defineMachine(` must have a test file beside the suites, named `<base>.machine.test.*` or
 * `<base>.test.*` (`<base>` = the machine file's own name without its extension), that calls
 * `expectTable(`: the test that decides EVERY (state, event) pair, so a state or an event added
 * without deciding its pairs fails the build.
 *
 * With no machine yet the scan finds nothing and passes; the fixture tests below prove it can fail.
 */
const ROOT = path.resolve(__dirname, "..");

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

/** The directories whose files may define a machine: tracked source, not tests. */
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
    path.join(root, "apps", "gateway", "lib"),
    path.join(root, "apps", "client", "src"),
    ...perPackage,
  ];
}

/** Comments out, so a doc mention of `defineMachine(` is not a definition. */
function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\w"'`])\/\/.*$/gm, "$1");
}

/** A call, not the kit's own declaration (`function defineMachine(`). */
export function definesMachine(text: string): boolean {
  return /(?<![\w$.])(?<!function\s)defineMachine\s*\(/.test(
    withoutComments(text),
  );
}

export interface Gap {
  file: string;
  reason: string;
}

export function findGaps(root: string): Gap[] {
  const machines = sourceDirs(root)
    .flatMap(walk)
    .filter((f) => SOURCE.test(f) && !TEST.test(f))
    .filter((f) => definesMachine(fs.readFileSync(f, "utf8")));
  if (machines.length === 0) return [];

  const tests = ["apps", "packages", "tests"]
    .flatMap((d) => walk(path.join(root, d)))
    .filter((f) => TEST.test(f));

  return machines.flatMap((file) => {
    const rel = path.relative(root, file);
    const base = path.basename(file).replace(/\.[^.]+$/, "");
    const candidates = tests.filter((t) => {
      const name = path.basename(t);
      return (
        name.startsWith(`${base}.machine.test.`) ||
        name.startsWith(`${base}.test.`)
      );
    });
    if (candidates.length === 0) {
      return [
        {
          file: rel,
          reason: `defines a machine but no ${base}.machine.test.* exists`,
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

describe("every state machine has its table test", () => {
  it("the repository passes (vacuously until a machine lands)", () => {
    expect(findGaps(ROOT)).toEqual([]);
  });
});

describe("the guard fails on a machine without a table (break, then fix)", () => {
  let root: string;
  const put = (rel: string, text: string) => {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "machines-guard-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const machine = `import { defineMachine } from "@clankerlabs/common/core";
export const lamp = defineMachine({ name: "lamp", initial: "a", events: [], states: { a: { terminal: true } } });
`;

  it("passes when nothing defines a machine, and ignores the kit's own declaration and prose", () => {
    put(
      "packages/common/src/core/machine.ts",
      "/** `defineMachine(spec)` */\nexport function defineMachine(spec) { return spec; }\n// defineMachine(x)\n",
    );
    put("apps/gateway/src/other.js", "export const x = 1;\n");
    expect(findGaps(root)).toEqual([]);
  });

  it("fails on a machine with no test at all", () => {
    put("apps/gateway/src/lamp.js", machine);
    expect(findGaps(root)).toEqual([
      {
        file: path.join("apps", "gateway", "src", "lamp.js"),
        reason: "defines a machine but no lamp.machine.test.* exists",
      },
    ]);
  });

  it("fails on a test of that name that never calls expectTable", () => {
    put("apps/gateway/src/lamp.js", machine);
    put(
      "apps/gateway/test/lamp.machine.test.mjs",
      "// expectTable(lamp, {})\nit('x', () => {});\n",
    );
    const gaps = findGaps(root);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.reason).toMatch(/never calls expectTable\(/);
  });

  it("passes once a <base>.machine.test.* calls expectTable", () => {
    put("apps/gateway/src/lamp.js", machine);
    put(
      "apps/gateway/test/lamp.machine.test.mjs",
      "import { expectTable } from '@clankerlabs/common/core/machine-test';\nexpectTable(lamp, {});\n",
    );
    expect(findGaps(root)).toEqual([]);
  });

  it("accepts the machine's own <base>.test.* when it calls expectTable", () => {
    put("apps/client/src/lib/lamp.ts", machine);
    put(
      "apps/client/src/lib/lamp.test.ts",
      "import { expectTable } from '@clankerlabs/common/core/machine-test';\nexpectTable(lamp, {});\n",
    );
    expect(findGaps(root)).toEqual([]);
  });

  it("scans every package's src", () => {
    put("packages/orchestrator/src/host/lamp.ts", machine);
    expect(findGaps(root).map((g) => g.file)).toEqual([
      path.join("packages", "orchestrator", "src", "host", "lamp.ts"),
    ]);
  });
});
