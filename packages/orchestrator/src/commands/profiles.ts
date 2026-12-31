import { profilesJson, renderProfiles } from "../host/profiles.ts";
import { runtimeOf } from "../runtime/index.ts";
import type { VerbContext } from "./context.ts";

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
