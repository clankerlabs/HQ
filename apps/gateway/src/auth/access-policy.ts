// When does this gateway ask GitHub again whether a signed-in person is still admitted, and when does the answer given at
// sign-in stand until the token runs out? One function states it (`accessRecheckPolicy`), the Worker logs it once per run,
// and a test pins it against what `accessStillOk` (src/auth/access.ts) really does. It decides nothing: the policy itself is
// src/auth/access.ts's, and is unchanged.
//
// The rule, as `accessStillOk` applies it to every request that carries a token:
//   - the user list (GATEWAY_GITHUB_USERS) is configuration: read on every request, no question to ask;
//   - push access to a gate repository (GATEWAY_GITHUB_REPO) is asked again, per person, every recheck period;
//   - an organisation (GATEWAY_GITHUB_ORG) is asked again only when the GitHub App is installed (GATEWAY_GITHUB_APP_ID,
//     GATEWAY_GITHUB_APP_KEY): without it the organisation is a gate at sign-in ONLY, and a person who leaves it keeps
//     a token that is still valid until it expires (GATEWAY_TOKEN_TTL_DAYS), or until a repository gate or the user list refuses them;
//   - when GitHub cannot be asked the last answer stands, until GATEWAY_ACCESS_UNKNOWN_MS, then the person is refused.
import { messageOf } from "@clankerlabs/common/core/values";
import type { Settings } from "../shared/env.ts";
import { gated as hasGate, githubSettings } from "./settings.ts";
import { githubApp } from "./github-app.ts";

/**
 * `{ gated, recheckS, ceilingH, orgs, repos, users, reasked: string[], standsAtSignIn: string[], summary }`: which gates are
 * asked again while a token lives, which are not, and the one line that says it. `gated` is false for a server that admits
 * everybody (no sign-in, or no gate).
 */
export function accessRecheckPolicy(env: Settings) {
  const github = githubSettings(env);
  const gated = github.mode === "github" && hasGate(github);
  const app = !!githubApp(env);
  const reasked: string[] = [];
  const standsAtSignIn: string[] = [];
  if (gated) {
    if (github.users.length)
      reasked.push("the user list (read on every request)");
    if (github.repos.length)
      reasked.push(`push access to ${github.repos.join(" or ")}`);
    if (github.orgs.length)
      (app ? reasked : standsAtSignIn).push(
        `membership of ${github.orgs.join(" or ")}`,
      );
  }
  const recheckS = Math.round(github.recheckMs / 1000);
  const ceilingH = Math.round((github.unknownMs / 3_600_000) * 100) / 100;
  const summary = !gated
    ? "access: no gate, nothing is re-checked after sign-in"
    : `access: re-asked every ${recheckS} s while a token lives: ${reasked.join("; ") || "nothing"}` +
      `; the answer at sign-in stands until the token expires (${github.ttlDays} d) for: ${standsAtSignIn.join("; ") || "nothing"}` +
      (standsAtSignIn.length
        ? " (install the GitHub App to re-ask an organisation)"
        : "") +
      `; when GitHub cannot be asked the last answer stands for ${ceilingH} h, then the person is refused`;
  return {
    gated,
    recheckS,
    ceilingH,
    orgs: github.orgs,
    repos: github.repos,
    users: github.users,
    reasked,
    standsAtSignIn,
    summary,
  };
}

let said = false;
/** Logs the policy once per isolate (no secret in it: names of organisations and repositories, and numbers). */
export function logAccessRecheckPolicy(env: Settings) {
  if (said) return;
  said = true;
  try {
    const p = accessRecheckPolicy(env);
    console.log(
      JSON.stringify({
        event: "gateway.access_recheck",
        gated: p.gated,
        recheckS: p.recheckS,
        ceilingH: p.ceilingH,
        reasked: p.reasked,
        standsAtSignIn: p.standsAtSignIn,
        summary: p.summary,
      }),
    );
  } catch (error) {
    said = false;
    console.warn(
      "[gateway] the access recheck policy could not be described:",
      messageOf(error),
    );
  }
}
