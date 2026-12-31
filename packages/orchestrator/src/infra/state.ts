import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { HostSpec } from "../schema/host.ts";
import type { EngineState, StateBackend } from "../providers/state/types.ts";
import {
  cloudflareObjects,
  folderObjects,
  s3Objects,
  type StateObjects,
} from "../providers/state/objects.ts";
import {
  r2CredentialFromToken,
  type R2Credential,
} from "../providers/resources/r2-credentials.ts";
import { STATE_BUCKET } from "./outputs-store.ts";
import { privateBase, privateFolder } from "./workdir.ts";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import {
  oidcSession,
  oidcSessionHeld,
  type OidcSettings,
} from "../providers/state/aws-oidc.ts";

/** The environment variable the runner's ONE GitHub secret reaches the engine as. */
export const STATE_TOKEN_ENV = "REPLICATOR_STATE_TOKEN";

/** The profile name the state's own bucket key goes by, so no other AWS credential around is taken for it. */
const STATE_PROFILE = "hq-state";
const STATE_CREDENTIALS_ENV = "HQ_STATE_CREDENTIALS";

/**
 * The environment that gives the infrastructure program the bucket's key under its own profile. The key
 * stays in the environment: the file only says to read it there. The person's own AWS configuration is
 * kept in the same file, so a provider that uses it still finds it.
 */
function stateProfileEnv(
  key: R2Credential,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const theirs =
    env.AWS_CONFIG_FILE ?? path.join(os.homedir(), ".aws", "config");
  const own = fs.existsSync(theirs) ? fs.readFileSync(theirs, "utf8") : "";
  const file = path.join(privateBase(), "aws-config");
  fs.writeFileSync(
    file,
    `${own}\n[profile ${STATE_PROFILE}]\ncredential_process = "${process.execPath}" -p process.env.${STATE_CREDENTIALS_ENV}\n`,
    { mode: 0o600 },
  );
  return {
    AWS_CONFIG_FILE: file,
    [STATE_CREDENTIALS_ENV]: JSON.stringify({
      Version: 1,
      AccessKeyId: key.accessKeyId,
      SecretAccessKey: key.secretAccessKey,
    }),
  };
}

/** The objects of an account's state bucket, over its state token. */
export function accountObjects(
  accountId: string,
  token: string,
  f?: typeof fetch,
): StateObjects {
  return cloudflareObjects({
    accountId,
    bucket: STATE_BUCKET,
    token,
    ...(f ? { fetch: f } : {}),
  });
}

/**
 * The state in a bucket of the owner's own Cloudflare account: a host's
 * (`state.backend: r2`) and a repository's environments. The credential is the token in
 * `REPLICATOR_STATE_TOKEN`; the account id and the app name are identifiers, not secrets.
 */
export class CloudflareState implements StateBackend {
  readonly kind = "orchestrator" as const;
  readonly backend = "r2" as const;
  readonly stackName: string;
  readonly backendUrl: string;

  readonly app: string;
  readonly stage: string;
  readonly accountId: string;
  private readonly processEnv: NodeJS.ProcessEnv;

  constructor(
    app: string,
    stage: string,
    accountId: string,
    processEnv: NodeJS.ProcessEnv,
  ) {
    this.app = app;
    this.stage = stage;
    this.accountId = accountId;
    this.processEnv = processEnv;

    this.stackName = `${app}/${stage}`;
    this.backendUrl = `r2://${accountId}/${STATE_BUCKET}`;
  }

  private token(): string {
    const token = this.processEnv[STATE_TOKEN_ENV];
    if (!token)
      throw new Error(
        `the state is in Cloudflare but ${STATE_TOKEN_ENV} is not set (state ${this.stackName})`,
      );
    return token;
  }

  env(): NodeJS.ProcessEnv {
    return {
      CLOUDFLARE_API_TOKEN: this.token(),
      CLOUDFLARE_DEFAULT_ACCOUNT_ID: this.accountId,
    };
  }

  async engine(deps: { fetch?: typeof fetch }): Promise<EngineState> {
    // The token IS the bucket's key: the one credential opens the state, and there is no second one to store.
    const key = await r2CredentialFromToken({
      apiToken: this.token(),
      accountId: this.accountId,
      fetch: (deps.fetch ?? fetch) as unknown as FetchLike,
    });
    const q = new URLSearchParams({
      endpoint: `https://${this.accountId}.r2.cloudflarestorage.com`,
      region: "auto",
      s3ForcePathStyle: "true",
      profile: STATE_PROFILE,
    });
    return {
      url: `s3://${STATE_BUCKET}?${q.toString()}`,
      env: stateProfileEnv(key, this.processEnv),
    };
  }

  describe(): string {
    return `orchestrator state ${this.stackName} (Cloudflare account ${this.accountId.slice(0, 6)}…)`;
  }

  objects(deps: { fetch?: typeof fetch }): StateObjects {
    return accountObjects(this.accountId, this.token(), deps.fetch);
  }
}

/**
 * The folder a folder backend keeps its state in, by the XDG base directories:
 *
 *   - `file`: the user's data folder, `$XDG_DATA_HOME/hq/state` (else the `share` folder of `~/.local`):
 *     it outlives every run and every working folder, on this one machine;
 *   - `ephemeral`: the user's runtime folder, `$XDG_RUNTIME_DIR/hq/state`, or where there is none
 *     the system's temporary folder, `<tmp>/hq-<uid>/state`: it ends with the machine (a CI runner,
 *     an agent's sandbox) unless `hq state export` takes it along.
 *
 * Nothing else is read: there is no older place to look in.
 */
export function folderStateRoot(
  backend: "file" | "ephemeral",
  env: NodeJS.ProcessEnv,
  o: { home?: () => string; tmpdir?: () => string; uid?: () => string } = {},
): string {
  const home = o.home ?? (() => os.homedir());
  const set = (v: string | undefined) => {
    const t = v?.trim();
    // A relative value is invalid by the specification and is ignored.
    return t && path.isAbsolute(t) ? t : undefined;
  };
  if (backend === "file")
    return path.join(
      set(env.XDG_DATA_HOME) ?? path.join(home(), ".local", "share"),
      "hq",
      "state",
    );
  const runtime = set(env.XDG_RUNTIME_DIR);
  if (runtime) return path.join(runtime, "hq", "state");
  const uid =
    o.uid ??
    (() =>
      typeof process.getuid === "function"
        ? String(process.getuid())
        : os.userInfo().username);
  return path.join((o.tmpdir ?? os.tmpdir)(), `hq-${uid()}`, "state");
}

/**
 * A folder backend (`state.backend: file` or `ephemeral`): the state and the encrypted stored
 * values in a folder of the user who runs the verbs, with no account and no token (the vendor-free baseline).
 */
class FolderState implements StateBackend {
  readonly kind = "orchestrator" as const;
  readonly stackName: string;
  readonly backendUrl: string;
  readonly root: string;

  readonly app: string;
  readonly stage: string;
  readonly backend: "file" | "ephemeral";

  constructor(
    app: string,
    stage: string,
    backend: "file" | "ephemeral",
    processEnv: NodeJS.ProcessEnv,
  ) {
    this.app = app;
    this.stage = stage;
    this.backend = backend;

    this.stackName = `${app}/${stage}`;
    this.root = folderStateRoot(backend, processEnv);
    this.backendUrl = pathToFileURL(this.root).href;
  }

  /** Make the folder, closed to everyone else; idempotent. */
  private ready(): void {
    const parent = path.dirname(this.root);
    fs.mkdirSync(path.dirname(parent), { recursive: true });
    for (const dir of [parent, this.root])
      privateFolder(
        dir,
        "a state folder must be a real folder of the user who runs hq, closed to everyone else",
      );
    fs.chmodSync(this.root, 0o700);
  }

  env(): NodeJS.ProcessEnv {
    return {};
  }

  async engine(): Promise<EngineState> {
    this.ready();
    return { url: this.backendUrl, env: {} };
  }

  objects(): StateObjects {
    this.ready();
    return folderObjects(this.root);
  }

  describe(): string {
    return this.backend === "file"
      ? `orchestrator state ${this.stackName} (this machine's data folder, ${this.root})`
      : `orchestrator state ${this.stackName} (ephemeral: this machine's runtime folder, ${this.root}; it ends with the machine unless \`hq state export\` takes it along)`;
  }
}

/**
 * `state.backend: s3` — the state and the encrypted secret store in
 * a bucket of YOUR AWS account, in `region`, made by the first write. The credential is the
 * environment's (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and the session token of a
 * role); the engine stores none, and no Cloudflare account is involved. A runner or a
 * laptop that can reach the bucket can open the state, so scope its role to the
 * state bucket the way the Cloudflare token is scoped to its own.
 *
 * With `state.oidc` the runner holds no key at all: it proves its
 * identity with the token its CI mints (`id-token: write`) and the engine
 * swaps that for short-lived credentials of the named role before it opens the
 * state (`prepare`), handing the program the session instead of an
 * ambient key. Only the role's trust policy decides who may do that.
 */
class S3State implements StateBackend {
  readonly kind = "orchestrator" as const;
  readonly backend = "s3" as const;
  readonly stackName: string;
  readonly backendUrl: string;
  readonly app: string;
  readonly stage: string;
  readonly region: string;
  readonly bucket: string;
  private readonly oidc: OidcSettings | undefined;

  private readonly processEnv: NodeJS.ProcessEnv;

  constructor(spec: HostSpec, processEnv: NodeJS.ProcessEnv = {}) {
    this.processEnv = processEnv;

    const region = spec.state.region;
    if (!region) throw new Error("S3State needs `state.region`");
    const bucket = spec.state.bucket;
    if (!bucket) throw new Error("S3State needs `state.bucket`");
    this.region = region;
    this.bucket = bucket;
    this.app = spec.state.app;
    this.stage = spec.id;
    this.stackName = `${this.app}/${this.stage}`;
    this.backendUrl = `s3://${bucket}?region=${region}`;
    const o = spec.state.oidc;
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

  async engine(): Promise<EngineState> {
    return { url: this.backendUrl, env: this.env() };
  }

  objects(deps: { fetch?: typeof fetch }): StateObjects {
    return s3Objects({
      bucket: this.bucket,
      region: this.region,
      endpoint:
        this.processEnv.AWS_ENDPOINT_URL_S3 || this.processEnv.AWS_ENDPOINT_URL,
      credentials: () => {
        const env = { ...this.processEnv, ...this.env() };
        if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY)
          throw new Error(
            `state ${this.stackName} is in S3 but the environment holds no AWS credentials (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, with AWS_SESSION_TOKEN for a role): with \`state.oidc\` the engine assumes the role; otherwise export them from your role or profile`,
          );
        return {
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          sessionToken: env.AWS_SESSION_TOKEN,
        };
      },
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
  }

  describe(): string {
    return `orchestrator state ${this.stackName} (S3 bucket ${this.bucket}, ${this.region}${this.oidc ? `, role ${this.oidc.roleArn} through the runner's identity token` : ""})`;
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
 * nothing about the token — `tokenAccounts` asks Cloudflare.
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

/** The state backend a host spec names. ONE place picks it: every verb asks this and nothing else decides (`tests/no-vendor-branches.test.ts`). */
export function stateFor(
  spec: HostSpec,
  processEnv: NodeJS.ProcessEnv,
): StateBackend {
  const o = spec.state;
  switch (o.backend) {
    case "r2":
      if (!o.accountId) throw new Error("an r2 state needs `state.accountId`");
      return new CloudflareState(o.app, spec.id, o.accountId, processEnv);
    case "file":
    case "ephemeral":
      return new FolderState(o.app, spec.id, o.backend, processEnv);
    case "s3":
      return new S3State(spec, processEnv);
  }
}

/**
 * A verb that creates real resources must be able to find its state again. A
 * GitHub-hosted runner starts empty and is thrown away, so a `file` home would
 * be created fresh, and lost, on every run. A host whose state is `ephemeral`
 * says that is what it wants (the runner is the host, and both end together),
 * and is not asked about here.
 */
export function assertStateOutlivesRun(
  spec: HostSpec,
  env: NodeJS.ProcessEnv,
): void {
  if (
    spec.state.backend === "file" &&
    env.GITHUB_ACTIONS === "true" &&
    env.RUNNER_ENVIRONMENT !== "self-hosted"
  )
    throw new Error(
      `host ${spec.id} keeps its state on one machine (state.backend: file), and a GitHub-hosted runner has no such state: run this verb from the machine that holds it (or a self-hosted runner on it), move the state to a bucket (\`hq state move --to r2\`), or, for a host that ends with the runner, declare it (state.backend: ephemeral)`,
    );
}
