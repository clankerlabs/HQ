import type { HostProvider } from "../index.js";

/**
 * Load the owner's provider modules (`provider: custom`) inside the PROGRAM's
 * process. The engine bundled each one into the work folder beside the entry
 * (infra/automation.ts), so its provider-package imports resolve to the same
 * pinned install the engine's own resources use.
 */
export async function loadCustomModules(
  paths: Partial<Record<"compute" | "dns", string>> | undefined,
): Promise<Partial<Record<"compute" | "dns", HostProvider>> | undefined> {
  if (!paths || !Object.keys(paths).length) return undefined;
  const out: Partial<Record<"compute" | "dns", HostProvider>> = {};
  for (const [kind, file] of Object.entries(paths) as [
    "compute" | "dns",
    string,
  ][]) {
    const mod = (await import(file)) as { default?: HostProvider };
    if (!mod.default || typeof mod.default !== "object")
      throw new Error(
        `${file}: a provider module must default-export an object (\`export default { compute: { declare(ctx) { … } } }\`)`,
      );
    out[kind] = mod.default;
  }
  return out;
}
