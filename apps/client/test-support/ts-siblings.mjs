// A resolve hook for `node --test`: the shared package (@clankerlabs/common, TypeScript that Node
// strips types from) names its siblings with a `.js` ending, as TypeScript and the bundlers read it.
// Plain Node does not map that to the `.ts` file, so a relative `.js` that is missing is tried as `.ts`.
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (e) {
    if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /^\.{1,2}\/.*\.js$/.test(specifier)) return next(specifier.replace(/\.js$/, '.ts'), context);
    throw e;
  }
}
