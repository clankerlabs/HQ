#!/usr/bin/env node
// `orchestrator` entrypoint: registers tsx and runs the TypeScript sources as they are, which is
// how the composite action runs it (`pnpm install --frozen-lockfile` in packages/orchestrator, no
// build step). tsx is therefore a runtime dependency, not a dev one.
"use strict";
const path = require("node:path");

require("tsx/cjs");
// `require.main` is THIS file, so cli.ts's own `require.main === module` guard does not fire:
// call main() explicitly.
require(path.join(__dirname, "..", "src", "cli.ts")).main();
