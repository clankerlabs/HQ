// The boards a caller may use, as `GET /b` lists them: a team's board is not listed to someone outside the team, and a
// guest sees the ones they are a guest of.
import type { Env } from "../shared/env.ts";
import { inBatches } from "../shared/batches.ts";
import { registryOf } from "./call.ts";
import type { MadeBoard } from "./registry.ts";
import { guestBoardNames } from "./guests.ts";
import { teamAdmits } from "./teams.ts";

const AT_ONCE = 8;

export async function visibleBoards(
  env: Env,
  caller: { readonly login: string; readonly guest?: true },
  origin: string,
): Promise<MadeBoard[]> {
  const boards = await registryOf(env).list(origin);
  if (caller.guest) {
    const invited = await guestBoardNames(env, caller.login);
    return boards.filter((b) => invited.includes(b.name));
  }
  const admitted = await inBatches(boards, AT_ONCE, async (b) =>
    (await teamAdmits(env, b.name, caller.login)) ? [b] : [],
  );
  return admitted.flat();
}
