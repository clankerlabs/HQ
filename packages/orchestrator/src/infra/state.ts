import * as os from "node:os";
import * as path from "node:path";
import type { HostSpec } from "../schema/host.js";
import type { StateBackend, StateHome } from "../providers/state/types.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import {
  oidcSession,
  oidcSessionHeld,
  type OidcSettings,
} from "../providers/state/aws-oidc.js";

/** The environment variable the runner's ONE GitHub secret reaches the engine as. */
export const STATE_TOKEN_ENV = "REPLICATOR_STATE_TOKEN";

/**
 * `state.provider: orchestrator` — the host's state, secrets and checkpoint in a
 * bucket of the owner's own Cloudflare account. The credential is the token
 * in `REPLICATOR_STATE_TOKEN`; the account id and the app name are in the host
 * spec (identifiers, not secrets). The stack is `<app>/<host id>`.
 */
export class OrchestratorState implements StateBackend {
  readonly kind = "orchestrator" as const;
  readonly home: StateHome = "cloudflare";
  readonly stackName: string;
  readonly backendUrl: string;
  readonly app: string;
  readonly stage: string;
  readonly accountId: string;

  constructor(
    spec: HostSpec,
    private readonly processEnv: NodeJS.ProcessEnv,
  ) {
    if (spec.state.provider !== "orchestrator" || !spec.state.orchestrator)
      throw new Error("OrchestratorState needs `state.provider: orchestrator`");
    this.app = spec.state.orchestrator.app;
    this.stage = spec.id;
    const accountId = spec.state.orchestrator.accountId;
    if (!accountId)
      throw new Error("OrchestratorState needs `state.orchestrator.accountId`");
    this.accountId = accountId;
    this.stackName = `${this.app}/${this.stage}`;
    this.backendUrl = `r2://${this.accountId}/sst-state`;
  }

  env(): NodeJS.ProcessEnv {
    const token = this.processEnv[STATE_TOKEN_ENV];
    if (!token)
      throw new Error(
        `state.provider is orchestrator but ${STATE_TOKEN_ENV} is not set (state ${this.stackName})`,
      );
    return {
      CLOUDFLARE_API_TOKEN: token,
      CLOUDFLARE_DEFAULT_ACCOUNT_ID: this.accountId,
    };
  }

  describe(): string {
    return `orchestrator state ${this.stackName} (Cloudflare account ${this.accountId.slice(0, 6)}…)`;
  }
}

/**
 * `state.orchestrator.backend: local` — the state and the encrypted secret store
 * in the config folder of the user who runs the verbs: no cloud account, no
 * token (the vendor-free baseline). The binary
 * keeps them under `$XDG_CONFIG_HOME/sst/state` (else `~/.config/sst/state`), so
 * they outlive any working folder; they live on ONE machine, and a second
 * runner needs a bucket home instead.
 */
class LocalState implements StateBackend {
  readonly kind = "orchestrator" as const;
  readonly home: StateHome = "local";
  readonly stackName: string;
  readonly backendUrl: string;
  readonly app: string;
  readonly stage: string;

  constructor(spec: HostSpec, processEnv: NodeJS.ProcessEnv) {
    if (spec.state.provider !== "orchestrator" || !spec.state.orchestrator)
      throw new Error("LocalState needs `state.provider: orchestrator`");
    this.app = spec.state.orchestrator.app;
    this.stage = spec.id;
    this.stackName = `${this.app}/${this.stage}`;
    const config =
      processEnv.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    this.backendUrl = `file://${path.join(config, "sst", "state")}`;
  }

  env(): NodeJS.ProcessEnv {
    return {};
  }

  describe(): string {
    return `orchestrator state ${this.stackName} (this machine's config folder)`;
  }
}

/**
 * `state.orchestrator.backend: aws` — the state and the encrypted secret store in
 * a bucket of YOUR AWS account, in `region`. The credential is whatever the
 * AWS tooling already finds (environment, profile, role): the engine neither
 * reads nor stores one, and no Cloudflare account is involved. A runner or a
 * laptop that can reach the bucket can open the state, so scope its role to the
 * state bucket the way the bucket-token is scoped on the other home.
 *
 * With `state.orchestrator.oidc` the runner holds no key at all: it proves its
 * identity with the token its CI mints (`id-token: write`) and the engine
 * swaps that for short-lived credentials of the named role before it opens the
 * state (`prepare`), handing the binary the session triple instead of an
 * ambient key. Only the role's trust policy decides who may do that.
 */
class AwsState implements StateBackend {
  readonly kind = "orchestrator" as const;
  readonly home: StateHome = "aws";
  readonly stackName: string;
  readonly backendUrl: string;
  readonly app: string;
  readonly stage: string;
  readonly region: string;
  private readonly oidc: OidcSettings | undefined;

  constructor(
    spec: HostSpec,
    private readonly processEnv: NodeJS.ProcessEnv = {},
  ) {
    if (spec.state.provider !== "orchestrator" || !spec.state.orchestrator)
      throw new Error("AwsState needs `state.provider: orchestrator`");
    const region = spec.state.orchestrator.region;
    if (!region) throw new Error("AwsState needs `state.orchestrator.region`");
    this.region = region;
    this.app = spec.state.orchestrator.app;
    this.stage = spec.id;
    this.stackName = `${this.app}/${this.stage}`;
    this.backendUrl = `aws://${region}`;
    const o = spec.state.orchestrator.oidc;
    this.oidc = o && {
      roleArn: o.roleArn,
      audience: o.audience,
      sessionName: o.sessionName ?? `orchestrator-${spec.id}`.slice(0, 64),
    };
  }

  async prepare(deps: { fetch: FetchLike }): Promise<void> {
    if (!this.oidc) return;
    await oidcSession({
      settings: this.oidc,
      region: this.region,
      fetch: deps.fetch,
      env: this.processEnv,
    });
  }

  env(): NodeJS.ProcessEnv {
    const base = { AWS_REGION: this.region, AWS_DEFAULT_REGION: this.region };
    if (!this.oidc) return base;
    const session = oidcSessionHeld(this.oidc, this.region);
    if (!session)
      throw new Error(
        `state ${this.stackName} opens with role ${this.oidc.roleArn}, but the role has not been assumed yet (the engine does it in \`prepare\` before it opens the state)`,
      );
    return { ...base, ...session };
  }

  describe(): string {
    return `orchestrator state ${this.stackName} (AWS, ${this.region}${this.oidc ? `, role ${this.oidc.roleArn} through the runner's identity token` : ""})`;
  }
}

const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/**
 * The state account is the TRUST BOUNDARY (docs/environments.md): the bucket
 * name is fixed per Cloudflare account and the token that opens it decrypts
 * every stage's secrets in that account. So a repository's declared
 * `state.accountId` must be the account the runner's token was issued for
 * (`ORCHESTRATOR_STATE_ACCOUNT`, an identifier the workflow sets beside the
 * token); a config that points elsewhere is refused with both ids named,
 * before any store is opened. Offline: it compares identifiers and proves
 * nothing about the token — `verifyTokenAccount` asks Cloudflare.
 */
export function assertStateAccount(
  app: string,
  declared: string | undefined,
  runner: string | undefined,
): string {
  for (const [what, id] of [
    ["state.accountId", declared],
    ["ORCHESTRATOR_STATE_ACCOUNT", runner],
  ] as const)
    if (id !== undefined && id !== "" && !ACCOUNT_ID.test(id))
      throw new Error(
        `${app}: ${what} \`${id}\` is not a Cloudflare account id (32 hex characters)`,
      );
  if (declared && runner && declared !== runner)
    throw new Error(
      `${app}: state.accountId is ${declared}, but this runner's token belongs to account ${runner}. A state account is a trust boundary: one token opens every secret in it. Point the config at ${runner}, or run with a token issued for ${declared}.`,
    );
  const id = declared || runner;
  if (!id)
    throw new Error(
      `${app}: the state account is not known — set state.accountId in the config or ORCHESTRATOR_STATE_ACCOUNT`,
    );
  return id;
}

/** The accounts a token can open, from Cloudflare (`doctor` and a deliberate preflight; not on every verb). */
export async function tokenAccounts(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const PAGE = 50;
  const ids: string[] = [];
  for (let page = 1; ; page++) {
    const res = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts?per_page=${PAGE}&page=${page}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (!res.ok)
      throw new Error(
        `Cloudflare refused the state token while listing its accounts (HTTP ${res.status})`,
      );
    const body = (await res.json()) as { result?: { id?: string }[] };
    const result = body.result ?? [];
    ids.push(...result.flatMap((a) => (a.id ? [a.id] : [])));
    if (result.length < PAGE) return ids;
  }
}

/** Throws when the token cannot open `account` — the online half of the trust-boundary check. */
export async function verifyTokenAccount(
  token: string,
  account: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const held = await tokenAccounts(token, fetchImpl);
  if (!held.includes(account))
    throw new Error(
      `the state token cannot open account ${account} (it opens ${held.length ? held.join(", ") : "no account"}): a token is issued for one trust domain`,
    );
}

/**
 * The state backend a host spec names. ONE place picks the home: every verb
 * asks this and nothing else decides (`tests/no-vendor-branches.test.ts`), so a
 * second home is a class here, a row in the schema's `state.orchestrator.backend`
 * enum and nothing in the verbs.
 */
export function stateFor(
  spec: HostSpec,
  processEnv: NodeJS.ProcessEnv,
): StateBackend {
  switch (spec.state.orchestrator?.backend ?? "cloudflare") {
    case "cloudflare":
      return new OrchestratorState(spec, processEnv);
    case "local":
      return new LocalState(spec, processEnv);
    case "aws":
      return new AwsState(spec, processEnv);
  }
}

/**
 * A verb that creates real resources must be able to find its state again. A
 * GitHub-hosted runner starts empty and is thrown away, so a `local` home would
 * be created fresh, and lost, on every run. (A throwaway state inside one job,
 * plan and render with no resource created, is fine and not asked about here.)
 */
export function assertStateOutlivesRun(
  spec: HostSpec,
  env: NodeJS.ProcessEnv,
): void {
  if (
    spec.state.orchestrator?.backend === "local" &&
    env.GITHUB_ACTIONS === "true" &&
    env.RUNNER_ENVIRONMENT !== "self-hosted"
  )
    throw new Error(
      `host ${spec.id} keeps its state on one machine (state.orchestrator.backend: local), and a GitHub-hosted runner has no such state: run this verb from the machine that holds it (or a self-hosted runner on it), or move the state to a bucket (state.orchestrator.backend: cloudflare or aws)`,
    );
}
