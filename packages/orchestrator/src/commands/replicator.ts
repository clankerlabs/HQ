import { spawn } from "node:child_process";
import * as path from "node:path";
import type { Io, VerbHandler } from "./context.ts";

/**
 * `replicator export|check|notes|publish`: the mechanism that turns a release of a repository into a
 * copy for another owner and publishes it. The mechanism is plain Node (`../replicator/*.ts`, which Node
 * runs as they are: no build and no dependency, as in `../deploy`) so every copy carries it and a workflow can run it from a
 * checkout; this module only routes the verb to its file, with the same arguments, streams and exit code.
 */

/** The verbs, each the file of the same name in `replicator/`. */
export const REPLICATOR_VERBS = [
  "export",
  "check",
  "notes",
  "publish",
] as const;
type ReplicatorVerb = (typeof REPLICATOR_VERBS)[number];

/** Where the plain Node files are: `replicator/` beside `src/`. */
const REPLICATOR_DIR = path.resolve(import.meta.dirname, "..", "replicator");

/** Calls `emit` with each whole line of what the program writes, and with the rest when it ends. */
function lineSink(emit: (line: string) => void): {
  push: (chunk: Buffer) => void;
  end: () => void;
} {
  let rest = "";
  return {
    push(chunk) {
      rest += chunk.toString("utf8");
      let at = rest.indexOf("\n");
      while (at >= 0) {
        emit(rest.slice(0, at));
        rest = rest.slice(at + 1);
        at = rest.indexOf("\n");
      }
    },
    end() {
      if (rest) emit(rest);
      rest = "";
    },
  };
}

/**
 * The handler of `replicator <verb>`: runs the verb's file with the words after the verb unchanged
 * (the CLI has already refused a flag the verb does not take) and resolves to the program's exit code.
 */
export function replicatorVerb(verb: ReplicatorVerb): VerbHandler {
  return (ctx) => runReplicator(verb, ctx.argv, ctx.io);
}

function runReplicator(
  verb: ReplicatorVerb,
  args: string[],
  io: Io,
): Promise<number> {
  const script = path.join(REPLICATOR_DIR, `${verb}.ts`);
  return new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: io.env,
      stdio: ["inherit", "pipe", "pipe"],
    });
    const out = lineSink(io.out);
    const err = lineSink(io.err);
    child.stdout.on("data", out.push);
    child.stderr.on("data", err.push);
    child.on("error", (e) => {
      io.err(`error: ${e.message}`);
      resolve(1);
    });
    child.on("close", (code, signal) => {
      out.end();
      err.end();
      resolve(signal ? 1 : (code ?? 1));
    });
  });
}
