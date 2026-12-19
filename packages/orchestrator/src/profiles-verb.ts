import { profilesJson, renderProfiles } from "./profiles.js";
import { runtimeOf } from "./runtime/index.js";
import type { VerbContext } from "./verb-io.js";

const built = (runtime: Parameters<typeof runtimeOf>[0]["runtime"]): boolean =>
  runtimeOf({ runtime }).built;

/** `orchestrator profiles [--json]`: the profile table (profiles.ts). Reads nothing, exit 0. */
export async function profilesVerb(ctx: VerbContext): Promise<number> {
  ctx.io.out(
    ctx.flags.json === true
      ? JSON.stringify(profilesJson(built), null, 2)
      : renderProfiles(built),
  );
  return 0;
}
