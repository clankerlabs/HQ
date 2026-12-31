#!/usr/bin/env node
// Builds what the published package holds (`prepack`): hq, the coordinator and the lifecycle kit side by side, as in a checkout and
// in a pod's image, with their TypeScript turned into JavaScript, because Node runs no TypeScript under node_modules.
// The types are erased and each `./x.ts` import is made `./x.js`; nothing else changes.
//
//   node scripts/build-package.ts [<folder>]     default: dist
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const dist = path.resolve(process.argv[2] ?? path.join(PACKAGE_DIR, "dist"));
const TS_IMPORT = /((?:\bfrom|\bimport)\s*\(?\s*"\.{1,2}\/[^"\n]*)\.ts"/g;

rmSync(dist, { recursive: true, force: true });
for (const name of ["hq", "coordinator"]) {
  const from = path.join(PACKAGE_DIR, "..", name);
  const files = ["bin", "src"].flatMap((folder) =>
    readdirSync(path.join(from, folder), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((e) => e.isFile())
      .map((e) => path.relative(from, path.join(e.parentPath, e.name))),
  );
  for (const file of files) {
    const to = path.join(dist, name, file.replace(/\.ts$/, ".js"));
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(path.join(from, file), to);
    const text = readFileSync(to, "utf8");
    writeFileSync(
      to,
      (file.endsWith(".ts") ? stripTypeScriptTypes(text) : text).replace(
        TS_IMPORT,
        '$1.js"',
      ),
    );
  }
}
const manifestOf = (name: string) =>
  JSON.parse(
    readFileSync(path.join(PACKAGE_DIR, "..", name, "package.json"), "utf8"),
  );
const writeManifest = (name: string, fields: object) =>
  writeFileSync(
    path.join(dist, name, "package.json"),
    `${JSON.stringify(fields, null, 2)}\n`,
  );
const { name, version, type } = manifestOf("hq");
writeManifest("hq", { name, version, type, private: true, installed: true });
// The one file of the shared package the coordinator reads, at the same relative place.
const KIT = "common/src/core/lifecycle";
mkdirSync(path.dirname(path.join(dist, KIT)), { recursive: true });
writeFileSync(
  path.join(dist, `${KIT}.js`),
  stripTypeScriptTypes(
    readFileSync(path.join(PACKAGE_DIR, "..", `${KIT}.ts`), "utf8"),
  ),
);
writeManifest("common", { type, private: true });
cpSync(
  path.join(PACKAGE_DIR, "..", "coordinator", "package.json"),
  path.join(dist, "coordinator", "package.json"),
);
