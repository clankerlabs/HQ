// `expectTable` of the state-machine kit (`@clankerlabs/common/core/machine-test`, TypeScript that
// imports its sibling by a `.js` name), for a table test under `node --test`: bundled once, in
// memory, by the esbuild this unit already has, and imported from a data URL.
import { build } from "esbuild";
import path from "node:path";
import { projectRoot } from "./helpers.mjs";

const entry = path.join(projectRoot, "..", "..", "packages", "common", "src", "core", "machine-test.ts");
const out = await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "node", write: false, logLevel: "silent" });
const kit = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);

export const expectTable = kit.expectTable;
