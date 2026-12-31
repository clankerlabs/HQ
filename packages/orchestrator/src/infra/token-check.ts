import { assertStateAccount, tokenAccounts } from "./state.ts";
import type { StateObjects } from "../providers/state/objects.ts";
import { listStages } from "./state-list.ts";

/**
 * `orchestrator infra token-check`: is the state token the one this repository's
 * state account expects, and no wider?
 *
 * The boundary is the Cloudflare ACCOUNT that holds the state bucket
 * (docs/environments.md, "State tokens"): the bucket is one per account, and a
 * token that opens it opens every app's secrets in it. So the check is about the
 * account, not about a single app inside it:
 *
 *   declared   the config's `state.accountId` and the runner's
 *              `ORCHESTRATOR_STATE_ACCOUNT` must agree (offline, `assertStateAccount`);
 *   account    the accounts the token can open, from Cloudflare: it must open
 *              the declared one and only that one (a token for several
 *              accounts is wider than a trust domain);
 *   bucket     the token can read the state bucket for this app.
 *
 * When the token cannot list accounts at all (a token scoped to the bucket
 * need not be allowed to), that is a warning, and the bucket read stands as
 * the evidence: a token that reads account X's bucket is X's token. Nothing
 * here prints, returns or logs the token.
 */

type CheckState = "ok" | "warn" | "fail";

interface TokenCheckLine {
  name: "declared" | "account" | "bucket";
  state: CheckState;
  detail: string;
}

export interface TokenCheckReport {
  app: string;
  stage: string;
  /** The account the checks ran against, when it could be decided. */
  account?: string;
  ok: boolean;
  checks: TokenCheckLine[];
}

export interface TokenCheckInput {
  app: string;
  stage: string;
  /** The config's `state.accountId`. */
  declared: string | undefined;
  /** `ORCHESTRATOR_STATE_ACCOUNT`: the account the runner says its token belongs to. */
  runner: string | undefined;
  token: string;
  /** The state's objects in the decided account. */
  objects: (account: string) => Pick<StateObjects, "list">;
  fetch?: typeof fetch;
}

export async function tokenCheck(
  i: TokenCheckInput,
): Promise<TokenCheckReport> {
  const checks: TokenCheckLine[] = [];
  const done = (account?: string): TokenCheckReport => ({
    app: i.app,
    stage: i.stage,
    ...(account ? { account } : {}),
    ok: checks.every((c) => c.state !== "fail"),
    checks,
  });

  let account: string;
  try {
    account = assertStateAccount(i.app, i.declared, i.runner);
  } catch (e) {
    checks.push({
      name: "declared",
      state: "fail",
      detail: (e as Error).message,
    });
    return done();
  }
  checks.push({
    name: "declared",
    state: "ok",
    detail: `the config and the runner agree on state account ${account}`,
  });

  let held: string[] | undefined;
  try {
    held = await tokenAccounts(i.token, i.fetch);
  } catch (e) {
    checks.push({
      name: "account",
      state: "warn",
      detail: `${(e as Error).message}; the token's account is confirmed by the bucket read below instead`,
    });
  }
  if (held) {
    if (!held.includes(account)) {
      checks.push({
        name: "account",
        state: "fail",
        detail: `this repository's state is in account ${account}, but the token opens ${held.length ? held.join(", ") : "no account"}: it is a token for a different trust domain, and one is never used for another`,
      });
      // Nothing is read with a token that is not this account's.
      return done(account);
    }
    if (held.length > 1)
      checks.push({
        name: "account",
        state: "fail",
        detail: `the token opens ${held.length} accounts (${held.join(", ")}): issue one scoped to ${account} alone, so a leak opens one trust domain`,
      });
    else
      checks.push({
        name: "account",
        state: "ok",
        detail: `the token belongs to account ${account} and opens no other`,
      });
  }

  try {
    const stages = await listStages(i.objects(account), i.app);
    checks.push({
      name: "bucket",
      state: "ok",
      detail: `reads the state bucket of ${account} for ${i.app} (${stages.length} stage(s) held)`,
    });
  } catch (e) {
    checks.push({
      name: "bucket",
      state: "fail",
      detail: `cannot read the state bucket of ${account} for ${i.app}: ${(e as Error).message}`,
    });
  }
  return done(account);
}

export function renderTokenCheck(r: TokenCheckReport): string[] {
  const mark: Record<CheckState, string> = {
    ok: "ok  ",
    warn: "warn",
    fail: "FAIL",
  };
  return [
    ...r.checks.map((c) => `${mark[c.state]} ${c.name}: ${c.detail}`),
    r.ok
      ? `${r.app}/${r.stage}: the state token matches the state account`
      : `${r.app}/${r.stage}: the state token is refused`,
  ];
}
