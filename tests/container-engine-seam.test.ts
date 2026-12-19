/**
 * The container engine is one seam (`packages/orchestrator/src/runtime/compose/engine.ts`).
 *
 * Docker and Podman speak one command line, and the engine writes its scripts in that vocabulary
 * once; `withEngine` binds it to the host's engine, and a process the engine spawns itself asks
 * `engineArgv`. The day a module names `docker` as a program to spawn, or a runner hands a script to
 * a machine without binding the engine, a host that says `containerEngine: podman` runs half its
 * commands on a Docker it does not have. So:
 *
 *   - no module that spawns a process names `docker` or `podman` as the program (or an argument of
 *     the spawn): the adapter does;
 *   - a module that hands a script to a shell (`spawnScript`, `sshExec`) binds the engine
 *     (`withEngine`) before it does;
 *   - a target that is this machine carries the host's engine (`containerEngine`).
 *
 * When this refuses a change, route it through `runtime/compose/engine.ts`.
 */
import { describe, it, expect } from "@jest/globals";
import * as fs from "node:fs";
import * as path from "node:path";

const SRC = path.resolve(__dirname, "..", "packages", "orchestrator", "src");
const ADAPTER = path.join("runtime", "compose", "engine.ts");

function* sources(dir = SRC): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* sources(p);
    else if (e.name.endsWith(".ts")) yield p;
  }
}

const rel = (p: string) => path.relative(SRC, p);
const text = (p: string) => fs.readFileSync(p, "utf8");

/** The code of a module: block and line comments blanked, so a sentence about `docker` is not a use of it. */
const code = (s: string) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/^\s*\/\/.*$/gm, "");

describe("the container engine seam", () => {
  const all = [...sources()];

  it("finds the modules this holds (a count of zero would hold nothing)", () => {
    expect(all.length).toBeGreaterThan(100);
    expect(
      all.filter((p) => /child_process/.test(text(p))).length,
    ).toBeGreaterThan(0);
  });

  it("no module that spawns a process names the engine's program", () => {
    const offenders = all
      .filter((p) => rel(p) !== ADAPTER)
      .filter((p) => /from\s+["'](node:)?child_process["']/.test(text(p)))
      .filter((p) => /["'`](docker|podman)["'`]/.test(code(text(p))))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it("a module that hands a script to a shell binds the engine first", () => {
    const runners = all.filter((p) =>
      /\b(spawnScript|sshExec)\(/.test(code(text(p))),
    );
    expect(runners.map(rel).sort()).toEqual([
      path.join("transport", "local.ts"),
      path.join("transport", "ssh.ts"),
    ]);
    for (const p of runners)
      expect(code(text(p))).toMatch(/withEngine\(\s*script\s*,/);
  });

  it("a target that is this machine carries the host's engine", () => {
    const bare: string[] = [];
    let seen = 0;
    for (const p of all) {
      const s = code(text(p));
      for (const m of s.matchAll(/transport:\s*"local",?\n/g)) {
        // The literal of an SshTarget: it names a host key beside the transport.
        const around = s.slice(Math.max(0, m.index! - 300), m.index! + 200);
        if (!/hostKey/.test(around)) continue;
        seen++;
        if (!/containerEngine:/.test(around)) bare.push(rel(p));
      }
    }
    expect(seen).toBeGreaterThanOrEqual(3);
    expect(bare).toEqual([]);
  });
});
