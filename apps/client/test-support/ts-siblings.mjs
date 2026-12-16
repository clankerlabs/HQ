// A resolve hook for `node --test`:
//  - the shared package (@clankerlabs/common, TypeScript that Node strips types from) names its siblings
//    with a `.js` ending, as TypeScript and the bundlers read it. Plain Node does not map that to the
//    `.ts` file, so a relative `.js` that is missing is tried as `.ts`.
//  - `@brand/...` is the brand pack replica.json names (vite.config.ts aliases it the same way).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pickBrand } from '../brands/pick.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const replica = JSON.parse(fs.readFileSync(path.join(here, '..', '..', '..', 'replica.json'), 'utf8'));
const pack = pickBrand(path.join(here, '..', 'brands'), replica.brand?.id);

export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@brand/')) return next(pathToFileURL(path.join(pack.dir, specifier.slice('@brand/'.length))).href, context);
  try {
    return await next(specifier, context);
  } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^\.{1,2}\/.*\.js$/.test(specifier)) return next(specifier.replace(/\.js$/, '.ts'), context);
    throw e;
  }
}
