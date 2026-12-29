#!/usr/bin/env node
// The server's bundle: src/index.js and everything it imports, as ONE module workerd
// embeds (dist/gateway.js), with a metafile beside it (dist/gateway.meta.json) that
// names every source file the bundle holds. The sources are plain ES modules; the
// bundle exists so a dependency with a module tree of its own (the sign-in stack)
// can be part of the Worker. `pnpm run build`
// writes it, `pnpm test` runs it first, and the image builds it in its own stage.
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
mkdirSync(dist, { recursive: true });

// ONE copy of the sign-in stack. The shared package (`@clankerlabs/common`, linked, so its
// files live outside this directory) imports `better-auth` and `kysely` as bare names, and
// resolving them from where it lives would find the copy its own workspace installed (or,
// in the image build, none at all) and bundle a second one beside this unit's. Anything
// outside node_modules asking for them gets this unit's.
const oneCopy = {
  name: "one-copy",
  setup(b) {
    b.onResolve({ filter: /^(better-auth|kysely)(\/|$)/ }, (args) => {
      if (args.pluginData?.oneCopy || args.importer.includes("/node_modules/")) return undefined;
      return b.resolve(args.path, { resolveDir: root, kind: args.kind, pluginData: { oneCopy: true } });
    });
  },
};

// `./file.ts?text` is that file as it is, for what this server hands on rather than runs (lib/release-check).
const asText = {
  name: "as-text",
  setup(b) {
    b.onResolve({ filter: /\?text$/ }, (args) => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -"?text".length)), namespace: "text" }));
    b.onLoad({ filter: /.*/, namespace: "text" }, (args) => ({ contents: readFileSync(args.path, "utf8"), loader: "text", watchFiles: [args.path] }));
  },
};

const result = await build({
  plugins: [oneCopy, asText],
  entryPoints: [path.join(root, "src", "index.js")],
  outfile: path.join(dist, "gateway.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  // workerd: a package's `workerd`/`worker` export conditions first, then the browser's.
  conditions: ["workerd", "worker", "browser"],
  target: "es2022",
  // Node's built-ins stay imports (workerd provides them under `nodejs_compat`).
  external: ["node:*"],
  metafile: true,
  logLevel: "warning",
});
writeFileSync(path.join(dist, "gateway.meta.json"), JSON.stringify(result.metafile, null, 2));
const inputs = Object.keys(result.metafile.inputs).filter((f) => !f.includes("node_modules/"));
console.log(`gateway: dist/gateway.js from ${inputs.length} source file(s)`);
