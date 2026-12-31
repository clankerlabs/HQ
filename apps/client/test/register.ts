// `@brand/...` is the brand pack replica.json names, as vite.config.ts aliases it (`node --import`).
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pickBrand } from "../brands/pick.ts";

const here = import.meta.dirname;
const replica = JSON.parse(
  fs.readFileSync(path.join(here, "..", "..", "..", "replica.json"), "utf8"),
);
const pack = pickBrand(path.join(here, "..", "brands"), replica.brand?.id);

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith("@brand/")) return next(specifier, context);
    const file = path.join(pack.dir, specifier.slice("@brand/".length));
    return next(pathToFileURL(file).href, context);
  },
});
