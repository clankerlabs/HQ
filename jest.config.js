/** @type {import('ts-jest').JestConfigWithTsJest} */
const fs = require("node:fs");
const path = require("node:path");

// Roots are PATHS, not globs, and jest refuses to start when a listed root is
// missing ("Directory … in the roots option was not found"). `packages/` is
// listed only when it exists: a config that fails to load while that folder is missing would
// make the repo-level invariant tests unrunnable.
// A git hook (and a linked worktree) exports the repository that started the
// run: GIT_DIR and its companions. Every test that builds a repository of its
// own or spawns `git` must see its own, so the run starts without them. This
// is done here, not in a globalSetup file: jest would transform that file with
// the `.js` entry below, and ts-jest shares one compiler configuration per
// project, which would then drop `types` for every TypeScript suite.
for (const name of [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]) {
  delete process.env[name];
}

const roots = ["<rootDir>/tests"];
if (fs.existsSync(path.join(__dirname, "packages"))) {
  roots.push("<rootDir>/packages");
}

module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots,
  // `apps/client/` is deliberately NOT a root: it is its own package (Vite + React,
  // its own lockfile, `node --test` — plan layout "never a root workspace")
  // and its CI lives in the `client` job of .github/workflows/ci.yml. `vendor/` is reserved for
  // another project's tree: never ours to run or scan.
  // Two lanes. `pnpm test` runs with no network but loopback (scripts/loopback.sh) and skips the
  // `*.net.test.ts` files; `pnpm run test:net` (JEST_NET=1) runs only those, the tests that
  // reach a real host on purpose (a provider download).
  testMatch: process.env.JEST_NET
    ? [
        "<rootDir>/tests/**/*.net.test.ts",
        "<rootDir>/packages/*/test/**/*.net.test.ts",
      ]
    : [
        "<rootDir>/tests/**/*.test.ts",
        "<rootDir>/packages/*/test/**/*.test.ts",
      ],
  testPathIgnorePatterns: [
    ...(process.env.JEST_NET ? [] : ["\\.net\\.test\\.ts$"]),
    "/node_modules/",
    "<rootDir>/app/",
    "<rootDir>/vendor/",
  ],
  // kysely and better-auth's whole dependency graph (better-auth itself ships
  // ESM only, and pulls in @better-auth/*, better-call, @noble/*, jose,
  // nanostores and @better-fetch, all ESM-only too) need transforming for this
  // CJS runner; everything else in node_modules stays untransformed, which is
  // what keeps the run fast.
  // The Kubernetes client (the engine's `kube` transport) is ESM-only too, with openid-client
  // and oauth4webapi under it. pnpm keeps a package at `.pnpm/<name>@<version>/node_modules/<name>/`,
  // so the allowed list may follow that prefix as well as sit directly under `node_modules/`.
  transformIgnorePatterns: [
    "/node_modules/(?!(?:\\.pnpm/[^/]+/node_modules/)?(?:kysely/|better-auth/|@better-auth/|better-call/|@noble/|jose/|nanostores/|@better-fetch/|rou3/|@kubernetes/client-node/|openid-client/|oauth4webapi/|socks-proxy-agent/|agent-base/))",
  ],
  moduleFileExtensions: ["ts", "tsx", "js", "mjs", "jsx", "json", "node"],
  transform: {
    // The ESM JavaScript kysely and @noble/ed25519 ship, compiled down for this
    // runner. The target is explicit here and on the TypeScript entry below:
    // ts-jest builds ONE compiler configuration per project and both entries
    // share it, and with no target it lowers to ES2015, which turns noble's
    // `2n ** 256n` into Math.pow on a BigInt and throws at import.
    "^.+\\.m?js$": [
      "ts-jest",
      { tsconfig: { allowJs: true, module: "commonjs", target: "es2022" } },
    ],
    "^.+\\.tsx?$": [
      "ts-jest",
      {
        tsconfig: {
          strict: true,
          esModuleInterop: true,
          // EXPLICIT, because TypeScript 6 will not infer it (TS5011). ts-jest
          // compiles one file at a time with this inline config, so TS derives
          // the "common source directory" from whichever single file it was
          // handed — `./tests` for one suite, `./packages/orchestrator/test` for the
          // next. TS 5 guessed; TS 6 refuses, and every suite would fail to RUN
          // for a reason that is not its own.
          rootDir: ".",
          target: "es2022",
          types: ["node", "jest"],
          // Per-file transpilation (no cross-file type checks in the jest
          // hot path). It is a tsconfig flag now — the ts-jest option of the
          // same name is deprecated and gone in ts-jest 30.
          isolatedModules: true,
        },
      },
    ],
  },
  moduleNameMapper: {
    // NodeNext sources import siblings as `./x.js`; ts-jest resolves the
    // `.ts` behind it. Without this, every relative import in a package
    // written for ESM output is a "cannot find module" under jest.
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
  testTimeout: 30000,
};
