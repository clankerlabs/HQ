// apps/client/brands/pick.ts -- which brand pack this build wears: the folder `replica.json` `brand.id` names.
// Read by vite.config.ts and by the plain-node test hook (test/register.ts), so both see one pack.

import fs from "node:fs";
import path from "node:path";

export interface Brand {
  readonly name: string;
  readonly description: string;
  readonly themeColor: { readonly dark: string; readonly light: string };
}

export interface Pack {
  readonly id: string;
  /** The pack's folder: theme.css, brand.json and public/ (the icons and fonts the app serves). */
  readonly dir: string;
  readonly brand: Brand;
}

const ID = /^[a-z0-9][a-z0-9-]*$/;

/** The pack `id` names under `brandsDir`; a pack the folder does not hold stops the build, saying where it looked. */
export function pickBrand(brandsDir: string, id: unknown): Pack {
  if (typeof id !== "string" || !ID.test(id))
    throw new Error(
      `replica.json brand.id must name a folder of apps/client/brands (got ${JSON.stringify(id)})`,
    );
  const dir = path.join(brandsDir, id);
  for (const file of ["brand.json", "theme.css"]) {
    if (!fs.existsSync(path.join(dir, file)))
      throw new Error(
        `replica.json brand.id "${id}": ${path.join(dir, file)} is missing`,
      );
  }
  return {
    id,
    dir,
    brand: JSON.parse(
      fs.readFileSync(path.join(dir, "brand.json"), "utf8"),
    ) as Brand,
  };
}
