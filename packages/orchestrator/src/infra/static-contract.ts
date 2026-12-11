import type { AppDefinition } from "../index.js";

/** The Wrangler the toolkit uploads with: one pin for every repository, moved with the toolkit. */
export const WRANGLER_VERSION = "4.107.0";

/** The variable that carries the Cloudflare token a publish run uses: the one that opens the state. */
const PUBLISH_TOKEN_ENV = "REPLICATOR_STATE_TOKEN";

/**
 * The static-site toolkit's contract (the JSON it validates, seals and publishes
 * from), built from the `static` block of a repository's `orchestrator.app` plus what the
 * engine already knows: the app's name (`product`), the state account, the credential
 * variable, the toolkit's own version and the pinned Wrangler. Nothing is committed as a
 * file: the contract is regenerated from the config wherever the toolkit runs.
 *
 * `undefined` when the app publishes no static site.
 */
export function buildStaticContract(
  def: AppDefinition,
  toolkitVersion: string,
): Record<string, unknown> | undefined {
  const st = def.static;
  if (st === undefined) return undefined;
  const accountId = def.state?.accountId;
  if (!accountId)
    throw new Error(
      `${def.name}: \`static\` publishes with the state account's token, so \`state.accountId\` must name that account in orchestrator.app`,
    );
  const environments: Record<string, unknown> = {};
  const firstBranch = st.targets[0]?.environments;
  for (const [name, spec] of Object.entries(st.environments)) {
    const releaseRef =
      spec.releaseRef ??
      (name === "preview" || !firstBranch?.[name]
        ? undefined
        : `refs/heads/${firstBranch[name]!.productionBranch}`);
    environments[name] = {
      ...spec,
      ...(releaseRef !== undefined ? { releaseRef } : {}),
      orchestrator: { tokenEnv: PUBLISH_TOKEN_ENV, accountId },
    };
  }
  const withAppOrigin = Object.values(st.environments).some(
    (e) => e.appOrigin !== undefined,
  );
  const withDynamicOrigin = Object.values(st.environments).some(
    (e) => e.dynamicOrigin !== undefined,
  );
  return {
    schemaVersion: 1,
    toolkitVersion,
    product: def.name,
    adapter: st.adapter,
    environmentProfile: {
      environments: Object.keys(st.environments),
      ...(withAppOrigin ? { appOrigin: true } : {}),
      ...(withDynamicOrigin ? { dynamicOrigin: true } : {}),
    },
    wranglerVersion: WRANGLER_VERSION,
    ...(st.buildCommands ? { buildCommands: st.buildCommands } : {}),
    ...(st.apiBoundary ? { apiBoundary: st.apiBoundary } : {}),
    environments,
    targets: st.targets,
  };
}
