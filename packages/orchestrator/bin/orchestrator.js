#!/usr/bin/env node
// `orchestrator` entrypoint: registers tsx and runs the TypeScript sources as they are, which is
// how the composite action runs it (`pnpm install --frozen-lockfile` in packages/orchestrator, no
// build step). tsx is therefore a runtime dependency, not a dev one.
"use strict";
const path = require("node:path");
const { egressRestart } = require("./standard-egress.js");

const restart = egressRestart(process.env);
if (restart) {
  // Started once more, reading the proxy and the CA (standard-egress.js); signals reach it, and
  // its exit is this process's.
  const { spawn } = require("node:child_process");
  const child = spawn(
    process.execPath,
    [...process.execArgv, __filename, ...process.argv.slice(2)],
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
  require("tsx/cjs");
  // `require.main` is THIS file, so cli.ts's own `require.main === module` guard does not fire:
  // call main() explicitly.
  require(path.join(__dirname, "..", "src", "cli.ts")).main();
}
