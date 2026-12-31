import { createRequire } from "node:module";
import type { HostProvider } from "../index.ts";

/**
 * Load the owner's DNS provider module (`dns.provider: custom`) inside the PROGRAM's
 * process. The engine bundled each one into the work folder beside the entry
 * (infra/automation.ts), so its provider-package imports resolve to the same
 * pinned install the engine's own resources use.
 */
export async function loadCustomModules(
  paths: Partial<Record<"dns", string>> | undefined,
): Promise<Partial<Record<"dns", HostProvider>> | undefined> {
  if (!paths || !Object.keys(paths).length) return undefined;
  const out: Partial<Record<"dns", HostProvider>> = {};
  for (const [kind, file] of Object.entries(paths) as ["dns", string][]) {
    const mod = createRequire(import.meta.filename)(file) as {
      default?: HostProvider;
    };
    if (!mod.default || typeof mod.default !== "object")
      throw new Error(
        `${file}: a provider module must default-export an object (\`export default { machine: { declare(ctx) { … } } }\`)`,
      );
    out[kind] = mod.default;
  }
  return out;
}
