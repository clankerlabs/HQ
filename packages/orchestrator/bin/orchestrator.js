#!/usr/bin/env node
// Starts the engine (src/cli.ts). Plain JavaScript, so that a Node too old to run TypeScript can still say so.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(
    `error: the orchestrator needs Node 22.18 or newer, and this is ${process.version}`,
  );
  process.exit(1);
}
const { egressRestart } = await import("../src/shared/standard-egress.ts");

const restart = egressRestart(process.env);
if (restart) {
  // Started once more, reading the proxy and the CA (standard-egress.ts); signals reach it, and
  // its exit is this process's.
  const { spawn } = await import("node:child_process");
  const child = spawn(
    process.execPath,
    [...process.execArgv, import.meta.filename, ...process.argv.slice(2)],
    { stdio: "inherit", env: { ...process.env, ...restart } },
  );
  const forward = (signal) => () => child.kill(signal);
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, forward(s));
  child.on("exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else process.exit(code ?? 1);
  });
} else {
  const { main } = await import("../src/cli.ts");
  main();
}
