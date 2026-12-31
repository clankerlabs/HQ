#!/usr/bin/env node
// Builds dist/, all the image needs beside the web app and `workerd`:
//
//   gateway.js                  the Worker: src/index.ts and everything it imports, as ONE module workerd embeds
//   gateway.meta.json           every source file that bundle holds, for the tests
//   app/entry.js                the web app's workers, when the host serves the app (src/app)
//   app/assets-worker.js
//   gateway-server.js           the command that runs it all, on Node (src/server/cli.ts)
//
// `pnpm run build` runs it, `pnpm test` runs it first, and the image builds in its own stage.
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build, type BuildOptions, type Plugin } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const dist = path.join(root, "dist");

/**
 * ONE copy of the sign-in stack. The shared package (`@clankerlabs/common`, linked, so its files live outside this
 * directory) imports `better-auth` and `kysely` as bare names, and resolving them from where it lives would find the
 * copy its own workspace installed (or, in the image build, none at all) and bundle a second one beside this
 * package's. Anything outside node_modules asking for them gets this package's.
 */
const oneCopy: Plugin = {
  name: "one-copy",
  setup(plugin) {
    plugin.onResolve(
      { filter: /^(better-auth|kysely)(\/|$)/ },
      ({ path: name, importer, kind, pluginData }) =>
        pluginData?.oneCopy || importer.includes("/node_modules/")
          ? undefined
          : plugin.resolve(name, {
              resolveDir: root,
              kind,
              pluginData: { oneCopy: true },
            }),
    );
  },
};

/** `./file.ts?text` is that file as it is, for what this server hands on rather than runs (src/release-check). */
const asText: Plugin = {
  name: "as-text",
  setup(plugin) {
    plugin.onResolve({ filter: /\?text$/ }, ({ path: name, resolveDir }) => ({
      path: path.resolve(resolveDir, name.slice(0, -"?text".length)),
      namespace: "text",
    }));
    plugin.onLoad({ filter: /.*/, namespace: "text" }, ({ path: file }) => ({
      contents: readFileSync(file, "utf8"),
      loader: "text",
    }));
  },
};

// tsconfig.json points TypeScript at the sign-in's type declarations: the bundler takes the code (`oneCopy`).
const shared = {
  bundle: true,
  tsconfigRaw: {},
  format: "esm",
  target: "es2024",
  absWorkingDir: root,
  logLevel: "warning",
} satisfies BuildOptions;
const forWorkerd = {
  ...shared,
  platform: "browser",
  // A package's `workerd` and `worker` export conditions first, then the browser's.
  conditions: ["workerd", "worker", "browser"],
  // What workerd provides, Node's built-ins under `nodejs_compat`; and the web app's own worker, put beside its entry at start.
  external: ["node:*", "cloudflare:*", "./_worker.js"],
} satisfies BuildOptions;

rmSync(dist, { recursive: true, force: true });
const command = path.join(dist, "gateway-server.js");
const [worker] = await Promise.all([
  build({
    ...forWorkerd,
    plugins: [oneCopy, asText],
    entryPoints: ["src/index.ts"],
    outfile: path.join(dist, "gateway.js"),
    metafile: true,
  }),
  build({
    ...forWorkerd,
    entryPoints: ["src/app/entry.ts", "src/app/assets-worker.ts"],
    outdir: path.join(dist, "app"),
  }),
  build({
    ...shared,
    platform: "node",
    packages: "bundle",
    external: ["workerd"],
    entryPoints: ["src/server/cli.ts"],
    outfile: command,
  }),
]);
chmodSync(command, 0o755);
writeFileSync(
  path.join(dist, "gateway.meta.json"),
  JSON.stringify(worker.metafile),
);
console.log(
  `gateway: dist/gateway.js from ${Object.keys(worker.metafile.inputs).filter((file) => !file.includes("node_modules/")).length} source files`,
);
