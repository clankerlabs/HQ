/**
 * The portable pod model (`packages/orchestrator/src/pod/`) has no runtime in it.
 *
 * It is the one description of a pod every runtime renders from: Compose today
 * (`src/runtime/compose/`), in-place next. The day the model
 * imports a runtime, or says something only one runtime understands, the next
 * runtime has to read Compose to learn what a pod is. So:
 *
 *   - a module under `src/pod/` imports only the model's own modules and the
 *     planning modules it is made from (the plan's types, the schema, the
 *     engine's own image names and the container's env, layout, egress and
 *     front-network decisions), and no package at all: the model is data and
 *     pure functions;
 *   - nothing it reaches through value imports, however far, is a runtime
 *     (`src/runtime/`), the infrastructure driver (`src/infra/`, the only code
 *     that runs the infrastructure tool), what that tool declares
 *     (`src/providers/`) or a runtime's client (Docker, any
 *     `@pulumi/` provider package, a child process);
 *   - no Compose key appears in its code.
 *
 * When this refuses a change, the change belongs in a renderer under
 * `src/runtime/<runtime>/`, or the model needs a runtime-neutral word for it.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";

const SRC = path.resolve(
  import.meta.dirname,
  "..",
  "packages",
  "orchestrator",
  "src",
);
const POD = path.join(SRC, "pod");

/** What `src/pod/` may import, relative to `src/`. */
const ALLOWED_IMPORTS = [
  /^pod\/[a-z-]+\.ts$/,
  /^schema\/[a-z-]+\.ts$/,
  /^plan\/plan\.ts$/, // its types: a value import reaches the host checks and every provider (refused below)
  /^replica\/replica\.ts$/,
  /^container\/(env|egress|layout|front-network)\.ts$/,
];

/** A runtime's client, by import specifier: every provider package of the infrastructure tool is one. */
const RUNTIME_PACKAGES =
  /^(dockerode|docker-[a-z-]+|@kubernetes\/|@pulumi\/|node:child_process$|child_process$)/;

/** Modules of the engine a model must never reach, relative to `src/`: the runtimes, the infrastructure driver and what it declares. */
const RUNTIME_MODULES = /^(runtime|infra|providers)\//;

/** Compose's own keys and words: a renderer's vocabulary, never the model's. */
const COMPOSE_WORDS =
  /\b(network_mode|pull_policy|env_file|cap_add|cap_drop|security_opt|pids_limit|mem_limit|memswap_limit|depends_on|ipv4_address|service_healthy|service_started|docker-compose)\b|["'`]service:/;

interface Import {
  specifier: string;
  typeOnly: boolean;
}

/** Every `import … from` / `export … from` of a module, with whether it is type-only. */
function importsOf(text: string): Import[] {
  const out: Import[] = [];
  for (const m of text.matchAll(
    /(?:^|\n)\s*(import|export)(\s+type\b)?[^;]*?from\s*["']([^"']+)["']/g,
  ))
    out.push({ specifier: m[3]!, typeOnly: Boolean(m[2]) });
  // A dynamic import; `import("x").Name` is a type position, not a load.
  for (const m of text.matchAll(
    /\bimport\(\s*["']([^"']+)["']\s*\)(?!\.[A-Z])/g,
  ))
    out.push({ specifier: m[1]!, typeOnly: false });
  return out;
}

function resolve(from: string, specifier: string): string {
  return path.resolve(path.dirname(from), specifier);
}

const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");

const podFiles = fs
  .readdirSync(POD)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => path.join(POD, f));

/** The modules reached from `src/pod/` through value imports, and every package they import. */
function valueClosure(): { files: string[]; packages: Map<string, string> } {
  const seen = new Set<string>();
  const packages = new Map<string, string>();
  const stack = [...podFiles];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const i of importsOf(fs.readFileSync(f, "utf8"))) {
      if (i.typeOnly) continue;
      if (!i.specifier.startsWith(".")) {
        if (!packages.has(i.specifier)) packages.set(i.specifier, rel(f));
        continue;
      }
      stack.push(resolve(f, i.specifier));
    }
  }
  return { files: [...seen].map(rel).sort(), packages };
}

describe("the pod model has no runtime in it", () => {
  it("the scan reads real imports: the model, its builder and its routes are there, and each imports something", () => {
    assert.deepEqual(
      ["pod/build.ts", "pod/model.ts", "pod/routes.ts"].filter(
        (x) => !podFiles.map(rel).sort().includes(x),
      ),
      [],
    );
    for (const f of ["build.ts", "model.ts", "routes.ts"])
      assert.ok(
        importsOf(fs.readFileSync(path.join(POD, f), "utf8")).length > 0,
      );
    // The scanner sees what a refused change would add.
    assert.deepEqual(
      importsOf(
        'import { x } from "../runtime/compose/render.ts";\nimport type { Y } from "dockerode";\nconst k = await import("@kubernetes/client-node");\ntype H = import("../index.ts").HostProvider;',
      ),
      [
        { specifier: "../runtime/compose/render.ts", typeOnly: false },
        { specifier: "dockerode", typeOnly: true },
        { specifier: "@kubernetes/client-node", typeOnly: false },
      ],
    );
    assert.equal(RUNTIME_PACKAGES.test("@pulumi/docker"), true);
    assert.equal(RUNTIME_PACKAGES.test("@pulumi/command"), true);
    assert.equal(RUNTIME_PACKAGES.test("node:child_process"), true);
    assert.equal(RUNTIME_MODULES.test("infra/driver.ts"), true);
    assert.equal(RUNTIME_MODULES.test("runtime/compose/render.ts"), true);
    assert.equal(RUNTIME_MODULES.test("providers/compute/index.ts"), true);
    assert.equal(RUNTIME_MODULES.test("container/egress.ts"), false);
    assert.equal(COMPOSE_WORDS.test("network_mode: `service:net`"), true);
  });

  it("a module under src/pod/ imports no package, and only the model and the planning modules it is made from", () => {
    const hits: string[] = [];
    for (const f of podFiles)
      for (const i of importsOf(fs.readFileSync(f, "utf8"))) {
        if (!i.specifier.startsWith(".")) {
          hits.push(`${rel(f)}: package \`${i.specifier}\``);
          continue;
        }
        const target = rel(resolve(f, i.specifier));
        if (!ALLOWED_IMPORTS.some((r) => r.test(target)))
          hits.push(`${rel(f)}: \`${target}\``);
      }
    assert.deepEqual(hits, []);
  });

  it("nothing reached from src/pod/ through value imports is a runtime or a runtime's client", () => {
    const { files, packages } = valueClosure();
    assert.ok(files.includes("pod/build.ts"));
    assert.deepEqual(
      files.filter((f) => RUNTIME_MODULES.test(f)),
      [],
    );
    assert.deepEqual(
      [...packages]
        .filter(([p]) => RUNTIME_PACKAGES.test(p))
        .map(([p, from]) => `${p} <- ${from}`),
      [],
    );
  });

  it("no Compose key or word appears in the model's code (comments may name what a renderer does)", () => {
    const hits: string[] = [];
    for (const f of podFiles)
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/^\s*(\*|\/\/|\/\*)/.test(line)) return;
          if (COMPOSE_WORDS.test(line))
            hits.push(`${rel(f)}:${i + 1}  ${line.trim()}`);
        });
    assert.deepEqual(hits, []);
  });
});
