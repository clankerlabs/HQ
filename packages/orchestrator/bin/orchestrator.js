#!/usr/bin/env node
// `orchestrator` entrypoint. Prefers a compiled dist/ when one exists (a release
// build), otherwise registers tsx and runs the TypeScript sources directly —
// which is how the composite action runs it (`pnpm install --frozen-lockfile` in packages/orchestrator, no
// build step). tsx is therefore a runtime dependency, not a dev one.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const dist = path.join(__dirname, "..", "dist", "cli.js");
// `require.main` is THIS file, so cli.ts's own `require.main === module`
// guard does not fire — call main() explicitly.
if (fs.existsSync(dist)) {
  require(dist).main();
} else {
  require("tsx/cjs");
  require(path.join(__dirname, "..", "src", "cli.ts")).main();
}
