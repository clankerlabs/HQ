// What the tests need to read this package's TypeScript as it is, before any of them loads (`node --import`):
//
//   - `cloudflare:workers`, which workerd provides, as the two classes the sources extend;
//   - `./file?text`, that file as text, as the bundler takes it (scripts/build.ts);
//   - a `.js` name for a `.ts` file, as the shared package writes its own imports.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const WORKERS = `data:text/javascript,${encodeURIComponent(`
  export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
  export class RpcTarget {}
`)}`;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers")
      return { url: WORKERS, shortCircuit: true };
    if (specifier.endsWith("?text"))
      return {
        url: new URL(specifier, context.parentURL).href,
        shortCircuit: true,
      };
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.includes("/packages/common/")
    )
      return next(specifier.replace(/\.js$/, ".ts"), context);
    // One copy of the sign-in's packages, this package's, as in the bundle: the shared package may have none installed.
    if (
      /^(better-auth|kysely)(\/|$)/.test(specifier) &&
      context.parentURL?.includes("/packages/common/")
    )
      return next(specifier, { ...context, parentURL: import.meta.url });
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith("?text")) return next(url, context);
    const text = readFileSync(new URL(url.slice(0, -"?text".length)), "utf8");
    return {
      format: "module",
      source: `export default ${JSON.stringify(text)};`,
      shortCircuit: true,
    };
  },
});
