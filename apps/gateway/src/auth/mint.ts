// A GitHub token in, a gateway token out: the identity, the gates, the mint. The GitHub token is used for that one check
// and never kept.
import type { Env } from "../shared/env.ts";
import { agentIdFor } from "../shared/names.ts";
import { admit, assertGateUsable } from "./gates.ts";
import { gated, githubSettings } from "./settings.ts";
import type { Mint, MintedToken } from "./tokens.ts";

export async function mintForGithubToken(
  env: Env,
  token: string,
  label: string | undefined,
  mint: (what: Mint) => Promise<MintedToken>,
): Promise<MintedToken> {
  const github = githubSettings(env);
  assertGateUsable(github);
  const { who, guest, detail } = await admit(env, github, token);
  return mint({
    ...who,
    agent: agentIdFor(who.login, label),
    ttl_days: github.ttlDays,
    access_checked: gated(github),
    access_detail: detail,
    guest,
  });
}
