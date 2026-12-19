import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HostSpec } from "../schema/host.js";
import type { StateBackend, StateHome } from "../providers/state/types.js";
import {
  cloudflareObjects,
  folderObjects,
  type StateObjects,
} from "../providers/state/objects.js";
import { STATE_BUCKET } from "./outputs-store.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import {
  oidcSession,
  oidcSessionHeld,
  type OidcSettings,
} from "../providers/state/aws-oidc.js";

/** The environment variable the runner's ONE GitHub secret reaches the engine as. */
export const STATE_TOKEN_ENV = "REPLICATOR_STATE_TOKEN";

/**
 * `state.orchestrator.backend: r2` — the host's state, secrets and checkpoint in a
 * bucket of the owner's own Cloudflare account. The credential is the token
 * in `REPLICATOR_STATE_TOKEN`; the account id and the app name are in the host
 * spec (identifiers, not secrets). The stack is `<app>/<host id>`.
 */
export class OrchestratorState implements StateBackend {
  readonly kind = "orchestrator" as const;
  readonly home: StateHome = "cloudflare";
  readonly backend = "r2" as const;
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

  objects(deps: { fetch?: typeof fetch }): StateObjects {
    const token = this.env().CLOUDFLARE_API_TOKEN!;
    return cloudflareObjects({
      accountId: this.accountId,
      bucket: STATE_BUCKET,
      token,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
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
 * Where the binary keeps its config folder on a system whose own rule it follows (Go's
 * `os.UserConfigDir`): `~/Library/Application Support` on macOS, `%APPDATA%` on Windows.
 */
export function systemConfigFolder(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: () => string = () => os.homedir(),
): string {
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (!appData)
      throw new Error(
        "APPDATA is not set: the infrastructure binary keeps its config folder there on Windows",
      );
    return appData;
  }
  return path.join(home(), "Library", "Application Support");
}

/**
 * One level of a folder home: made 0700 when it is not there, and REFUSED when it is there and is
 * a symbolic link, not a folder, another user's, or writable by others. The state and the key that
 * decrypts its secrets sit side by side in it.
 */
function privateFolder(dir: string, tighten: boolean): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    fs.mkdirSync(dir, { mode: 0o700 });
    st = fs.lstatSync(dir);
  }
  const why = st.isSymbolicLink()
    ? "is a symbolic link"
    : !st.isDirectory()
      ? "is not a folder"
      : typeof process.getuid === "function" && st.uid !== process.getuid()
        ? "is another user's"
        : (st.mode & 0o022) !== 0
          ? `is writable by others (mode ${(st.mode & 0o777).toString(8)})`
          : undefined;
  if (why)
    throw new Error(
      `the state folder ${dir} ${why}: a state folder must be a real folder of the user who runs hq, closed to everyone else`,
    );
  if (tighten && (st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/**
 * A folder backend (`state.orchestrator.backend: file` or `ephemeral`): the state and the
 * encrypted secret store in a folder of the user who runs the verbs, with no account and no
 * token (the vendor-free baseline). It is the binary's `local` home, which keeps its files under
 * its config folder (`$XDG_CONFIG_HOME/sst/state`): the engine hands the binary the backend's
 * own folder as that config folder, so nothing of the host is written where the binary keeps
 * other apps' state, and links the binary's tools (`bin`, `plugins`) in from where the binary
 * keeps them for every app, so they are not fetched again.
 *
 * The binary reads `XDG_CONFIG_HOME` on Linux and the BSDs only. On macOS and Windows it keeps its
 * config folder where the system says (`~/Library/Application Support`, `%APPDATA%`) and nothing
 * moves it, so there a `file` state is that folder's, beside the binary's other apps, and an
 * `ephemeral` one is refused: the engine cannot put it where it would end with the run.
 *
 * Every child of the binary sees the changed `XDG_CONFIG_HOME` too; the program's commands
 * (`docker`, `ssh`, `tailscale`) read nothing from it.
 */
class FolderState implements StateBackend {
  readonly kind = "orchestrator" as const;
  readonly home: StateHome = "local";
  readonly backend: "file" | "ephemeral";
  readonly stackName: string;
  readonly backendUrl: string;
  readonly app: string;
  readonly stage: string;
  /** The folder the binary takes as its config folder. */
  readonly root: string;

  constructor(
    spec: HostSpec,
    private readonly processEnv: NodeJS.ProcessEnv,
    private readonly platform: NodeJS.Platform,
  ) {
    if (spec.state.provider !== "orchestrator" || !spec.state.orchestrator)
      throw new Error("a folder state needs `state.provider: orchestrator`");
    const backend = spec.state.orchestrator.backend;
    if (backend !== "file" && backend !== "ephemeral")
      throw new Error(`a folder state is file or ephemeral, not ${backend}`);
    this.backend = backend;
    this.app = spec.state.orchestrator.app;
    this.stage = spec.id;
    this.stackName = `${this.app}/${this.stage}`;
    this.root = this.placed()
      ? folderStateRoot(backend, processEnv)
      : systemConfigFolder(platform, processEnv);
    this.backendUrl = `file://${this.stateDir()}`;
  }

  /** Whether the engine places the binary's config folder (Linux, the BSDs), or the system does. */
  private placed(): boolean {
    return this.platform !== "darwin" && this.platform !== "win32";
  }

  /** The binary's own state folder inside the root. */
  stateDir(): string {
    return path.join(this.root, "sst", "state");
  }

  /** Make the root private and link the binary's tools in; idempotent. */
  private ready(): void {
    if (!this.placed()) {
      if (this.backend === "file") return;
      throw new Error(
        `host state ${this.stackName} is ephemeral, and on ${this.platform === "darwin" ? "macOS" : "Windows"} the infrastructure binary keeps its folder where the system says, not where it would end with the run: use backend: file, or a bucket (r2 or s3)`,
      );
    }
    const levels = [path.dirname(this.root), this.root];
    fs.mkdirSync(path.dirname(levels[0]!), { recursive: true });
    for (const [i, dir] of levels.entries()) privateFolder(dir, i === 1);
    const sst = path.join(this.root, "sst");
    privateFolder(sst, true);
    const config =
      (this.processEnv.XDG_CONFIG_HOME?.trim() &&
      path.isAbsolute(this.processEnv.XDG_CONFIG_HOME.trim())
        ? this.processEnv.XDG_CONFIG_HOME.trim()
        : undefined) ?? path.join(os.homedir(), ".config");
    const tools = path.join(config, "sst");
    if (path.resolve(tools) === path.resolve(sst)) return;
    for (const name of ["bin", "plugins"]) {
      const link = path.join(sst, name);
      try {
        fs.lstatSync(link);
        continue;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      fs.mkdirSync(path.join(tools, name), { recursive: true });
      fs.symlinkSync(path.join(tools, name), link);
    }
  }

  env(): NodeJS.ProcessEnv {
    this.ready();
    return this.placed() ? { XDG_CONFIG_HOME: this.root } : {};
  }

  objects(): StateObjects {
    this.ready();
    return folderObjects(this.stateDir());
  }

  describe(): string {
    return this.backend === "file"
      ? `orchestrator state ${this.stackName} (this machine's ${this.placed() ? "data" : "config"} folder, ${this.root})`
      : `orchestrator state ${this.stackName} (ephemeral: this machine's runtime folder, ${this.root}; it ends with the machine unless \`hq state export\` takes it along)`;
  }
}

/**
 * `state.orchestrator.backend: s3` — the state and the encrypted secret store in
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
class S3State implements StateBackend {
  readonly kind = "orchestrator" as const;
  readonly home: StateHome = "aws";
  readonly backend = "s3" as const;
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
      throw new Error("S3State needs `state.provider: orchestrator`");
    const region = spec.state.orchestrator.region;
    if (!region) throw new Error("S3State needs `state.orchestrator.region`");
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

  /**
   * Not reached yet: the binary finds an AWS home's bucket through the account's parameter store
   * (`/sst/bootstrap`), and which of a stage's objects live outside the bucket has not been proved
   * on an account. A copy that missed one would carry a state nobody can decrypt, so it is refused.
   */
  objects(): StateObjects {
    throw new Error(
      `state ${this.stackName} is kept in AWS, where the infrastructure binary finds its bucket through the account's parameter store: hq does not export, import or move an AWS state yet`,
    );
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

/**
 * The state backend a host spec names. ONE place picks the home: every verb
 * asks this and nothing else decides (`tests/no-vendor-branches.test.ts`), so a
 * second home is a class here, a row in the schema's `state.orchestrator.backend`
 * enum and nothing in the verbs.
 */
export function stateFor(
  spec: HostSpec,
  processEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): StateBackend {
  switch (spec.state.orchestrator?.backend ?? "r2") {
    case "r2":
      return new OrchestratorState(spec, processEnv);
    case "file":
    case "ephemeral":
      return new FolderState(spec, processEnv, platform);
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
    spec.state.orchestrator?.backend === "file" &&
    env.GITHUB_ACTIONS === "true" &&
    env.RUNNER_ENVIRONMENT !== "self-hosted"
  )
    throw new Error(
      `host ${spec.id} keeps its state on one machine (state.orchestrator.backend: file), and a GitHub-hosted runner has no such state: run this verb from the machine that holds it (or a self-hosted runner on it), move the state to a bucket (\`hq state move --to r2\`), or, for a host that ends with the runner, declare it (state.orchestrator.backend: ephemeral)`,
    );
}
