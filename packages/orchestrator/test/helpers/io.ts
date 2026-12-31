import { run, type Io } from "../../src/cli.ts";

/** A verb's output kept as lists, under this environment. */
export function recordedIo(env: NodeJS.ProcessEnv = {}): {
  io: Io;
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (s) => out.push(s), err: (s) => err.push(s), env },
    out,
    err,
  };
}

/** One command line of the engine: its exit code and what it printed. */
export async function runCli(env: NodeJS.ProcessEnv, ...argv: string[]) {
  const { io, out, err } = recordedIo(env);
  const code = await run(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}
