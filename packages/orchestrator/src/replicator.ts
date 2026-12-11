import { spawn } from "node:child_process";
import * as path from "node:path";

/**
 * `replicator export|check|notes|publish`: the mechanism that turns a release of a repository into a
 * copy for another owner and publishes it. The mechanism is plain Node (`../replicator/*.mjs`, no build
 * and no dependency, as `../deploy` is) so every copy carries it and a workflow can run it from a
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
const REPLICATOR_DIR = path.resolve(__dirname, "..", "replicator");

export interface ReplicatorIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
}

function isVerb(v: string | undefined): v is ReplicatorVerb {
  return REPLICATOR_VERBS.some((x) => x === v);
}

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
 * Runs `argv` (the words after `replicator`: the verb, then its arguments unchanged) and resolves to the
 * program's exit code. An unknown or missing verb is a usage error (2).
 */
export async function replicatorVerb(
  argv: string[],
  io: ReplicatorIo,
): Promise<number> {
  const [verb, ...args] = argv;
  if (!isVerb(verb)) {
    io.err(
      `error: replicator takes one of: ${REPLICATOR_VERBS.map((v) => `\`hq replicator ${v}\``).join(", ")} (see \`hq help\`)`,
    );
    return 2;
  }
  const script = path.join(REPLICATOR_DIR, `${verb}.mjs`);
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
