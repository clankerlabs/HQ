import type { InfraIo } from "../infra/driver.ts";
import { orchestratorAutomation } from "../infra/index.ts";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import type { StateBackend } from "../providers/state/types.ts";
import type { Fleet } from "../schema/fleet.ts";
import { hostRunner } from "../transport/local.ts";
import { defaultSshRunner, type SshRunner } from "../transport/ssh.ts";
import type { Step } from "./dns-gate.ts";
import type { ExposureSettle } from "./exposure.ts";
import { engineRoot, factoryRoot } from "./files.ts";
import type { GatewayConnectDecl } from "./gateway.ts";
import { defaultKeygen, type Keygen } from "./keygen.ts";
import { engineFetch } from "./loopback-fetch.ts";
import type { ProbeTcp } from "./probe.ts";
import type { TailscaleCli } from "./tailnet.ts";

/** The host's stack, open: what a verb asks of the program's state. */
export interface StackHandle {
  /** Preview and return the planned steps as the DNS gate reads them. */
  preview(): Promise<{
    steps: Step[];
    summary: Record<string, number>;
  }>;
  up(): Promise<Record<string, unknown>>;
  /**
   * Read the resources back into the state (a refresh). A stage of the compose runtime does this
   * before each preview: a container or network removed by hand on the machine is then made again.
   */
  refresh?(): Promise<void>;
  destroy(opts?: { previewOnly?: boolean }): Promise<{ steps: Step[] }>;
  outputs(): Promise<Record<string, unknown>>;
  /**
   * The state's resources only (urn + type). Read BEFORE any program runs so
   * `assertStackOwned` can refuse a stack that is not this program's.
   */
  export(): Promise<{ resources: ExportedResource[] }>;
}

export interface ExportedResource {
  urn: string;
  type: string;
}

export interface OpenStackArgs {
  envVars: NodeJS.ProcessEnv;
  /**
   * The program runs in a process of its own, so it cannot take a
   * closure: this names the module, the non-secret input and the resolved
   * secrets instead (infra/automation.ts).
   */
  entry: StackEntry;
}

interface StackEntry {
  app: string;
  stage: string;
  /** Where the stage's state is. */
  state: StateBackend;
  module: string;
  exportName: string;
  input: unknown;
  secrets?: Record<string, string>;
  /** The packages of the owner's own provider module (the spec's `providers`), name to exact version. */
  providers?: Readonly<Record<string, string>>;
  /** The owner's own provider modules to bundle beside the entry, by kind; the entry's input gains `customModules`. */
  bundles?: Partial<Record<"dns", string>>;
}

export interface Automation {
  open(args: OpenStackArgs): Promise<StackHandle>;
}

/** Every external edge of the host verbs, so the whole flow runs under test with fakes; `defaultDeps()` binds the real ones. */
export interface HostEngineDeps {
  env: NodeJS.ProcessEnv;
  fetch: FetchLike;
  ssh: SshRunner;
  automation: Automation;
  /** The infrastructure's own seams (infra/driver.ts); absent, the real ones. Tests inject fakes. */
  infra?: InfraIo;
  /**
   * Mints the host root keypair on the runner (`ssh-keygen -t ed25519`) —
   * reached only by `host up` / `plan host` when the secrets provider holds
   * neither half. Optional so a caller that never mints (the container
   * engine's deps, which extend this shape) need not carry it; absent, the
   * real `ssh-keygen` is used.
   */
  keygen?: Keygen;
  /**
   * The `tailscale` CLI on the machine the engine runs on (host/tailnet.ts):
   * how a host with `access.provider: tailscale` is reached. Absent, the
   * real one (`FACTORY_TAILSCALE`, default `tailscale`) is used; a missing
   * binary is not an error, the public address is tried and the log says why.
   */
  tailscale?: TailscaleCli;
  /** A TCP connect from here (host/probe.ts): is the host's public 22 still open? Absent, the real one. */
  probeTcp?: ProbeTcp;
  /** How long to wait for the host to show up as a tailnet peer after a join (tests shorten it). */
  tailnetWait?: { attempts: number; delayMs: number };
  /** How long the cloud's firewall gets to take an apply before TCP/22 still answering is a failure (tests shorten it). */
  exposureSettle?: ExposureSettle;
  /** How long a removal that Cloudflare refused waits before the next try (tests set 0). */
  destroyRetry?: { attempts: number; delayMs: number };
  log: (line: string) => void;
  now: () => Date;
  /** The HQ folder: `hosts/<id>.yml` and `factory.yml` are read from it, `init` and `bootstrap` write into it. */
  root: string;
  /** The engine checkout, whose `packages/orchestrator/host/` holds the files a converge delivers. Absent, `root`. */
  engineRoot?: string;
}

/**
 * What `host up` and `host converge` take beside the spec.
 *
 * `fleet` is the fleet file (`factory.yml`, parsed offline — only its repos
 * are read): gateway admits people with push access to the repositories
 * the fleet lists, so a host whose spec carries a
 * `gateway:` block cannot converge without it. A host without the block
 * never needs it.
 */
export interface HostVerbOptions {
  sysbox?: boolean;
  /**
   * This run creates or replaces the server, so the key recorded for the old
   * one is void and the new one is recorded in its place (set by `host up`
   * from its own preview; never by a flag).
   */
  rekeyHostKey?: boolean;
  fleet?: Pick<Fleet, "repos" | "pod"> & {
    host?: Fleet["host"];
    hosts?: Fleet["hosts"];
  };
  /**
   * The fleet's connect-capable servers (`agents.http[].connect`, read from
   * the enabled entries' dev-container files by the CLI): what
   * `GATEWAY_CONNECT_SERVERS` is built from (nothing in it is a secret).
   * Absent = none.
   */
  connect?: readonly GatewayConnectDecl[];
  /**
   * How long an ephemeral host lives, in seconds (`--ttl 2h`; the host's state is `ephemeral`): the timer
   * on the host stops its containers then, even when the job that made it is gone. Default `DEFAULT_TTL_SECONDS`.
   */
  ttlSeconds?: number;
}

export function defaultDeps(
  env: NodeJS.ProcessEnv = process.env,
): HostEngineDeps {
  return {
    env,
    fetch: engineFetch(),
    // Lazy: `ssh.ts` spawns a binary — it is not needed by `validate`/`plan`.
    ssh: lazySsh(),
    automation: orchestratorAutomation(),
    keygen: defaultKeygen,
    log: (line) => process.stdout.write(`${line}\n`),
    now: () => new Date(),
    root: factoryRoot(env),
    engineRoot: engineRoot(env),
  };
}

/** The host transport: a target on this machine runs in a local shell, any other over ssh. */
function lazySsh(): SshRunner {
  let real: SshRunner | undefined;
  const load = async () => (real ??= hostRunner(defaultSshRunner));
  return {
    run: async (t, s, o) => (await load()).run(t, s, o),
    waitReady: async (t, o) => (await load()).waitReady(t, o),
  };
}
