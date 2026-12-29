import { usesPrivateNetwork } from "../providers/access/index.js";
import {
  CUSTOM_NAME_PREFIX,
  customModules,
  rememberSpecDir,
  resolveModule,
  specDirOf,
  usesCustomProvider,
} from "../providers/custom.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  HostSpecSchema,
  isExistingUpstash,
  sshSettings,
  type HostSpec,
} from "../schema/host.js";
import { requiredSecrets } from "../schema/preflight.js";
import { assertWithinBudget } from "./cost.js";
import { formatIssues } from "../issues.js";
import { secretName } from "../schema/refs.js";
import { checkStackOutputs, describeVerdict } from "../outputs-gate.js";
import { renderConverge } from "./converge.js";
import { FRONT_LABEL, TRAEFIK_CONTAINER } from "../container/front-network.js";
import { provisionMachineEgress } from "../container/machine-egress.js";
import {
  hostFirewallEnabled,
  parseHostFirewall,
  renderHostNft,
  probeHostFirewall,
  settleHostFirewall,
  HOST_FIREWALL_TABLE,
  HOST_FIREWALL_UNIT,
} from "./host-firewall.js";
import { machineProvider } from "../providers/machine/index.js";
import {
  execAcquire,
  execDoctor,
  execList,
  execRelease,
  execResolve,
  sameIdentity,
  type ExecContext,
  type ExecIdentity,
  type ExecMachine,
} from "../providers/machine/exec.js";
import {
  publishAppRecord,
  publishToolsRecord,
  removeHostNames,
} from "./app-record.js";
import { goneToolsName } from "./tools.js";
import { assertNoDnsDeletions, type Step } from "./dns-gate.js";
import {
  gatewayConnectServers,
  gatewayEnv,
  gatewaySecretValues,
  gatewayRepos,
  type GatewayConnectDecl,
} from "./gateway.js";
import { coordinationRepo, type Fleet } from "../schema/fleet.js";
import { ActionNeededError } from "../action-needed.js";
import { noHostYet } from "../fleet/read.js";
import { engineRoot, factoryRoot, readHostFiles } from "./files.js";
import { hostDownMachine } from "./down.machine.js";
import { phase } from "./phase.js";
import { hostUpMachine } from "./up.machine.js";
import { resourceDestroy } from "./resource-destroy.machine.js";
import {
  gatewayTunnelName,
  logicalNames,
  programLogicalNames,
  tailscaleHostname,
} from "./layout.js";
import {
  DEFAULT_TTL_SECONDS,
  armExpiry,
  disarmExpiry,
  hasExpiry,
} from "./expiry.js";
import {
  machineDown,
  machineDownSteps,
  removeTailnetDevice,
  renderMachineDown,
} from "./machine-down.js";
import { ownerDownRefusal, replicasOf, tunnelRole } from "./gateway-tunnel.js";
import {
  defaultSshRunner,
  type HostKeyPolicy,
  type SshRunner,
  type SshTarget,
} from "../transport/ssh.js";
import { hostRunner } from "../transport/local.js";
import {
  HOST_KEY_SECRET,
  HostKeyError,
  HostKeyMismatch,
  hostKeyFingerprint,
  parseHostKeyLine,
} from "./hostkey.js";
import {
  hostKeyEffects,
  hostKeyStateOf,
  withRekeyIntent,
} from "./host-key.machine.js";
import {
  brokerRotationEffects,
  brokerRotationRefusal,
  brokerRotationStateOf,
  type BrokerRotationEvent,
} from "./broker-rotation.machine.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import { ingressProvider } from "../providers/ingress/index.js";
import { dnsProvider } from "../providers/dns/index.js";
import { hostProviderKeys } from "../providers/packages.js";
import {
  mintHostAuthKey,
  mintRunnerAuthKey,
  removeNamedDevices,
  removeHostDevicesForRepair,
  pruneStaleHostDevices,
  readTailnetPolicy,
} from "../providers/access/tailscale.js";
import {
  defaultTailscaleCli,
  openTailnetSession,
  type TailnetSession,
  type TailscaleCli,
} from "./tailnet.js";
import {
  DEFAULT_EXPOSURE_SETTLE,
  ExposureError,
  reconcileExposure,
  type ExposureSettle,
} from "./exposure.js";
import { defaultProbeTcp, type ProbeTcp } from "./probe.js";

export { ExposureError };
import type { ProgramOptions } from "../providers/context.js";
import { emptyR2Bucket } from "../providers/resources/empty-r2.js";
import {
  assertRuntimeRunnable,
  declaresComposeRuntime,
  composeHostFacts,
  machineTarget,
  podsOnHostScript,
} from "../runtime/compose/host-spec.js";
import { composeHostNames } from "../runtime/compose/names.js";
import { removeImages } from "../runtime/compose/stage.js";
import type { StateBackend, StateHome } from "../providers/state/types.js";
import {
  infraForHost,
  orchestratorAutomation,
  orchestratorSecretsFor,
  rootOutputs,
  assertStateOutlivesRun,
  stateFor,
} from "../infra/index.js";
import { programEnv, splitProgramEnv } from "../providers/program-env.js";
import { resourceSecretRefs } from "../providers/resources/index.js";
import { engineModule } from "../infra/workdir.js";
import type { SstRunner } from "../infra/driver.js";
import { FactorySecrets } from "../providers/secrets/factory-secrets.js";
import {
  AwsSecretsManager,
  defaultSecretsPrefix,
} from "../providers/secrets/aws-secrets-manager.js";
import {
  MissingSecretsError,
  type SecretMeta,
  type SecretsProvider,
} from "../providers/secrets/types.js";
import { sharedMasker } from "../providers/secrets/mask.js";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  gatewayFieldValue,
  gatewayRefEntries,
  gatewayRefEntriesFor,
  appRoutedByTraefik,
  hostServesApp,
  podGateDefaults,
} from "../schema/gateway-config.js";
import { defaultKeygen, type Keygen } from "./keygen.js";
import { FLEET_FILE } from "../fleet/fleet-file.js";
import { engineFetch } from "./loopback-fetch.js";
import {
  assertEngineFits,
  containerEngineOf,
  usernsProbe,
} from "../runtime/compose/engine.js";
import type { ContainerEngineId } from "../schema/host.js";
import { kubeTransport, type KubeTransport } from "../transport/kube.js";
import type { KubeTarget } from "../transport/kubeconfig.js";

/**
 * The HOST ENGINE — `orchestrator host up|down|converge`, `orchestrator resources
 * destroy`, `orchestrator secrets set`. Drives the program (program.ts) through
 * the infrastructure binary (infra/driver.ts) against the orchestrator state,
 * then does the RUNNER-side half that is deliberately not infrastructure:
 * fetch the tunnel token, mint a Tailscale key, converge over SSH, prune
 * stale devices.
 *
 * Every external edge is a seam on `HostEngineDeps` (the stack opener, the
 * binary's runner, HTTP, SSH, the clock) so the whole flow runs under test
 * with fakes; `defaultDeps()` binds the real ones. The real-account
 * `orchestrator plan host <id>` acceptance is the operator's to run.
 */
export interface StackHandle {
  /** Preview and return the planned steps as the DNS gate reads them. */
  preview(): Promise<{
    steps: Step[];
    summary: Record<string, number>;
    /**
     * The diff was READ and holds no change (as opposed to output nothing
     * could be read from, which is what the gate's empty-preview refusal is
     * for). An unchanged host is the normal second run of every verb.
     */
    unchanged?: boolean;
  }>;
  up(): Promise<Record<string, unknown>>;
  /**
   * Read the resources back into the state (a refresh). A stage of the compose runtime does this
   * before each preview: a container or network removed by hand on the machine is then made again.
   */
  refresh?(): Promise<void>;
  destroy(opts?: { previewOnly?: boolean }): Promise<{ steps: Step[] }>;
  outputs(): Promise<Record<string, unknown>>;
  /** The host id the stack is kept for, if it records one. */
  hostConfig(): Promise<string | undefined>;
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
  stackName: string;
  envVars: NodeJS.ProcessEnv;
  /**
   * The binary runs the program in its own process, so it cannot take a
   * closure: this names the module, the non-secret input and the resolved
   * secrets instead (infra/automation.ts).
   */
  entry: StackEntry;
}

interface StackEntry {
  app: string;
  stage: string;
  home: StateHome;
  module: string;
  exportName: string;
  input: unknown;
  secrets?: Record<string, string>;
  /** Provider keys (of `providerPins`) to initialise; absent: every pinned provider. */
  providerKeys?: string[];
  /** By-token providers the spec uses (`optionalProviderPins`): initialised even when `providerKeys` is absent. */
  optionalProviderKeys?: string[];
  /** Provider packages of the owner's own module (the spec's `providers`): installed, and initialised with the rest. */
  extraProviders?: Readonly<Record<string, string>>;
  /** Every stage of this app shares ONE work folder (providers installed once): for an app with a stage per developer, opened one at a time. */
  sharedWorkdir?: boolean;
  /** The owner's own provider modules to bundle beside the entry, by kind; the entry's input gains `customModules`. */
  bundles?: Partial<Record<"dns", string>>;
}

export interface Automation {
  open(args: OpenStackArgs): Promise<StackHandle>;
}

export interface HostEngineDeps {
  env: NodeJS.ProcessEnv;
  fetch: FetchLike;
  ssh: SshRunner;
  automation: Automation;
  /** The infrastructure binary's runner (infra/driver.ts); absent, the real one. Tests inject a fake. */
  infraRun?: SstRunner;
  /**
   * The `kube` transport (transport/kube.ts) for a cluster's kubeconfig: how a host on
   * `transport.provider: kube` runs a command, reads a log and waits for a container. Absent, the real
   * one, which loads the client library on first use. Tests inject one over a fake API server.
   */
  kube?: (target: KubeTarget) => KubeTransport;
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

// ── Spec loading ─────────────────────────────────────────────────────────────

/** Where `--host <id|path>` reads from: `hosts/<id>.yml` under the root; a path ending in .yml as-is. */
export function hostSpecPath(idOrPath: string, root: string): string {
  return /\.ya?ml$/.test(idOrPath)
    ? path.resolve(idOrPath)
    : path.join(root, "hosts", `${idOrPath}.yml`);
}

/** `--host <id>` → `hosts/<id>.yml` under the root; a path ending in .yml is read as-is. */
export function loadHostSpec(idOrPath: string, root: string): HostSpec {
  const file = hostSpecPath(idOrPath, root);
  if (!fs.existsSync(file))
    throw new ActionNeededError(
      `host spec ${file} not found (pass --host <id> for hosts/<id>.yml, or a path to a .yml)`,
    );
  const result = HostSpecSchema.safeParse(
    yaml.parse(fs.readFileSync(file, "utf8")),
  );
  if (!result.success)
    throw new ActionNeededError(
      `host spec ${file} is invalid:\n${formatIssues(result.error.issues)}`,
    );
  rememberSpecDir(result.data, path.dirname(file));
  return result.data;
}

// ── Providers ────────────────────────────────────────────────────────────────

export function stateBackend(
  spec: HostSpec,
  env: NodeJS.ProcessEnv,
): StateBackend {
  return stateFor(spec, env);
}

/**
 * The state backend, ready to hand the binary its environment: `stateBackend`
 * plus the backend's asynchronous setup (an AWS home that opens with a role
 * swaps the runner's identity token for short-lived credentials here). Every
 * verb that is about to run the binary or read the secrets store opens its
 * state through this; `stateBackend` alone is for the non-secret facts (name,
 * URL) a summary prints.
 */
export async function openState(
  spec: HostSpec,
  deps: Pick<HostEngineDeps, "env" | "fetch">,
): Promise<StateBackend> {
  const state = stateFor(spec, deps.env);
  await state.prepare?.({ fetch: deps.fetch });
  return state;
}

export function secretsProvider(
  spec: HostSpec,
  deps: Pick<HostEngineDeps, "env" | "infraRun" | "fetch"> &
    Partial<Pick<HostEngineDeps, "now" | "log">>,
  state: StateBackend,
): SecretsProvider {
  switch (spec.secrets.provider) {
    case "orchestrator":
      return orchestratorSecretsFor(
        spec,
        state,
        { ...(deps.infraRun ? { run: deps.infraRun } : {}) },
        {
          env: deps.env,
          ...(deps.now ? { now: deps.now } : {}),
          ...(deps.log ? { log: deps.log } : {}),
        },
      );
    case "factory-secrets":
      return new FactorySecrets(deps.env);
    case "aws-secrets-manager": {
      const o = spec.secrets.awsSecretsManager!;
      return new AwsSecretsManager({
        region: o.region,
        prefix: o.prefix ?? defaultSecretsPrefix(spec),
        kmsKeyId: o.kmsKeyId,
        // At request time, so a role the state home assumed (`oidc`) is the one in force.
        env: () => ({ ...deps.env, ...state.env() }),
        fetch: deps.fetch,
      });
    }
  }
}

/**
 * Every secret NAME a host operation reads: the preflight list (what the
 * providers need to create things) plus the credentials of the shared
 * backends, because the default Upstash provider needs its API credential
 * at plan time. R2 credentials are NOT here — a bucket is created with the
 * Cloudflare token; the S3 pair is only read by `resources destroy`. An
 * `existing` database's REST pair is not here either: the host program
 * declares nothing for it, so only a container provision reads the pair
 * (`container/lifecycle.ts` adds it beside the R2 pair).
 */
export function hostSecretNames(spec: HostSpec): string[] {
  const names = requiredSecrets(spec)
    .filter((s) => !s.optional)
    .map((s) => s.name);
  for (const ref of resourceSecretRefs(spec)) {
    const n = secretName(ref);
    if (!names.includes(n)) names.push(n);
  }
  return names;
}

/**
 * The names a host operation reads IF the provider holds them (gateway's
 * OAuth client id, `RequiredSecret.optional`). Resolved best-effort by
 * `resolveOptionalSecrets`; never a MissingSecretsError.
 */
export function optionalHostSecretNames(spec: HostSpec): string[] {
  return requiredSecrets(spec)
    .filter((s) => s.optional)
    .map((s) => s.name);
}

/**
 * `optionalHostSecretNames` without the values the engine alone writes (`GATEWAY_BROKER_SECRET_PREVIOUS`, set
 * and cleared by `secrets rotate --overlap` / `--finish`): the names a PERSON may be asked for or may store,
 * so the inbox, `secrets import`, the setup plan and the varlock schema never offer one.
 */
export function storableOptionalSecretNames(spec: HostSpec): string[] {
  const block = spec.gateway;
  const engineWritten = new Set<string>();
  if (block)
    for (const row of gatewayRefEntries()) {
      if (!row.engineWritten) continue;
      const v = gatewayFieldValue(block, row.field!);
      const ref = typeof v === "string" ? v : row.defaultRef;
      if (ref) engineWritten.add(secretName(ref));
    }
  return optionalHostSecretNames(spec).filter((n) => !engineWritten.has(n));
}

/** The OAuth client `resolveSshTarget` mints the runner's join key with — none for a host with no tailnet. */
function tailnetClientSecretNames(spec: HostSpec): string[] {
  const ts = usesPrivateNetwork(spec) ? spec.access.tailscale : undefined;
  if (!ts) return [];
  return [
    secretName(ts.oauthFrom.clientId),
    secretName(ts.oauthFrom.clientSecret),
  ];
}

/**
 * Everything a verb that only ssh-es to the host must resolve: the root key
 * and, on a tailnet host, the OAuth client that gets the runner onto it.
 * A verb that resolves the key alone reaches a public 22 that `host up`
 * closed (host-diagnostics).
 */
function sshAccessSecretNames(spec: HostSpec): string[] {
  // A host that is this machine is reached with no key (transport/local.ts).
  if (spec.transport.provider === "local") return [];
  return [
    secretName(sshSettings(spec).privateKey),
    ...tailnetClientSecretNames(spec),
  ];
}

/**
 * Every host secret in ONE read: the required names plus the optional ones
 * the provider holds. The provider names EVERY missing name at once, so
 * the happy path (all present) is one round trip and a missing optional
 * name costs exactly one more, asking only for what it did not list. A
 * missing REQUIRED name is the same MissingSecretsError it always was.
 */
async function resolveHostSecrets(
  provider: SecretsProvider,
  spec: HostSpec,
  log: (line: string) => void,
): Promise<Record<string, string>> {
  const required = hostSecretNames(spec);
  const optional = [...new Set(optionalHostSecretNames(spec))].filter(
    (n) => !required.includes(n),
  );
  try {
    return await provider.resolve([...required, ...optional]);
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
    const missingRequired = e.missing.filter((n) => required.includes(n));
    if (missingRequired.length)
      throw new MissingSecretsError(missingRequired, provider.describe());
    log(
      `optional secret(s) not set in ${provider.describe()}: ${e.missing.join(", ")} — continuing without them`,
    );
    return provider.resolve([
      ...required,
      ...optional.filter((n) => !e.missing.includes(n)),
    ]);
  }
}

// ── Stack ────────────────────────────────────────────────────────────────────

export interface OpenedStack {
  /** `machine.provider: exec`: the machine the program holds for this host now; absent when it holds none. */
  machine?: ExecMachine;
  stack: StackHandle;
  state: StateBackend;
  secrets: Record<string, string>;
  provider: SecretsProvider;
  /** The checkpoint as read at open (what `assertStackOwned` checked). */
  exported: { resources: ExportedResource[] };
}

/**
 * What a program that hands over the host's machine (`machine.provider: exec`) is called with: the spec's
 * own folder for a relative program path, the secrets this run resolved (its `env` and the public key).
 */
function execContextOf(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Readonly<Record<string, string>>,
): ExecContext {
  return {
    spec,
    secrets,
    cwd: specDirOf(spec, deps.root),
    log: deps.log,
  };
}

/**
 * The machine of a host a program hands over, asked for before the host's program runs and before any verb
 * that reaches it. `host up` (`acquire`) makes it, after the program's own `doctor` has said it can reach what
 * it manages; every other verb reads it as it is now (`resolve`), because its address can change, and a
 * machine the program does not hold is none: nothing here creates one. Nothing for any other machine.
 */
async function settleMachine(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Readonly<Record<string, string>>,
  acquire: boolean,
): Promise<ExecMachine | undefined> {
  if (!machineProvider(spec).handedOver) return undefined;
  const ctx = execContextOf(spec, deps, secrets);
  if (!acquire) {
    const found = await execResolve(ctx);
    if (!found)
      deps.log(
        `host ${spec.id}: the program behind machine.exec holds no machine for this host (\`host up\` makes it)`,
      );
    return found;
  }
  const ready = await execDoctor(ctx);
  deps.log(
    `host ${spec.id}: the program behind machine.exec is ready${ready.message ? `: ${ready.message}` : ""}`,
  );
  const machine = await execAcquire(ctx);
  deps.log(
    `host ${spec.id}: machine ${machine.identity.cloudId} at ${machine.address}${machine.created ? " (made by this call)" : ""}`,
  );
  return machine;
}

export async function openHostStack(
  spec: HostSpec,
  deps: HostEngineDeps,
  // `acquire` is `host up` alone and is never part of the program's input.
  { acquire, ...options }: ProgramOptions & { acquire?: boolean } = {},
): Promise<OpenedStack> {
  assertRuntimeRunnable(spec);
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  const secrets = await resolveHostSecrets(provider, spec, deps.log);
  const machine = await settleMachine(spec, deps, secrets, acquire === true);

  const zoneIds = await dnsProvider(spec).resolveZones(
    spec,
    secrets,
    deps.fetch,
  );

  // The state's home and the program's resources share one child environment;
  // where they need one variable with different values the home keeps it and
  // the resource value travels in the program's secrets (providers/program-env.ts).
  const split = splitProgramEnv(
    spec.id,
    programEnv(spec, secrets),
    state.env(),
  );
  const envVars = split.envVars;
  // The program behind `machine.exec` is called with its own credential; the stack's program never uses it.
  const programOnly = new Set(
    Object.values(spec.machine.exec?.env ?? {}).map(secretName),
  );
  const entrySecrets: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(secrets).filter(([n]) => !programOnly.has(n)),
    ),
    ...split.secrets,
  };
  const stack = await deps.automation.open({
    stackName: state.stackName,
    envVars,
    entry: {
      app: state.app,
      stage: state.stage,
      home: state.home,
      module: engineModule("../infra/host-entry.ts"),
      exportName: "orchestratorHost",
      // A home other than the live host's bucket has no state to disturb, so it
      // initialises only what the spec uses; the Cloudflare bucket home keeps
      // every pinned provider (a live host's checkpoint holds them all).
      ...(state.home !== "cloudflare"
        ? { providerKeys: hostProviderKeys(spec) }
        : { optionalProviderKeys: hostProviderKeys(spec) }),
      // The owner's own provider modules and the packages they use.
      ...(usesCustomProvider(spec)
        ? {
            extraProviders: spec.providers,
            bundles: Object.fromEntries(
              Object.entries(customModules(spec)).map(([kind, module]) => [
                kind,
                resolveModule(module, specDirOf(spec, deps.root)),
              ]),
            ),
          }
        : {}),
      // Programmatic options only: the optional names are a resolver concern,
      // so they never reach the input file on disk.
      input: {
        spec,
        zoneIds,
        options,
        ...(declaresComposeRuntime(spec)
          ? { composeHost: composeHostFacts(spec) }
          : {}),
        ...(machine ? { machine: { address: machine.address } } : {}),
      },
      secrets: entrySecrets,
    },
  });
  const configured = await stack.hostConfig();
  if (configured !== undefined && configured !== spec.id) {
    throw new Error(
      `stack ${state.stackName} is kept for host \`${configured}\` but the spec is \`${spec.id}\` — a stack is one host's state`,
    );
  }
  const exported = await stack.export();
  assertStackOwned(spec, state.stackName, exported);
  return {
    // The state keeps the address of the last apply; the program says where the machine is now.
    stack: machineProvider(spec).handedOver
      ? withMachineAddress(stack, machine)
      : stack,
    state,
    secrets,
    provider,
    exported,
    ...(machine ? { machine } : {}),
  };
}

/**
 * The state's outputs of a host whose machine a program hands over, with `serverIp` as the program says it is
 * now: for the verbs that read the checkpoint and never open the host's program (`host diagnostics`, `host trust`).
 */
async function outputsWithMachine(
  spec: HostSpec,
  deps: HostEngineDeps,
  provider: SecretsProvider,
  outputs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const seam = machineProvider(spec);
  if (!seam.handedOver) return outputs;
  const names = seam
    .preflightSecrets(spec)
    .flatMap((s) => (s.ref ? [secretName(s.ref)] : []));
  const found = await settleMachine(
    spec,
    deps,
    names.length ? await provider.resolve(names) : {},
    false,
  );
  return { ...outputs, serverIp: found?.address ?? "" };
}

/** The stack as the verbs read it: its `serverIp` is the machine's address as the program says it is now, empty when it holds none. */
function withMachineAddress(
  stack: StackHandle,
  machine: ExecMachine | undefined,
): StackHandle {
  return {
    ...stack,
    outputs: async () => ({
      ...(await stack.outputs()),
      serverIp: machine?.address ?? "",
    }),
  };
}

/** One-time operator cleanup for exact historical Tailscale registrations. */
export async function tailnetCleanup(
  spec: HostSpec,
  names: readonly string[],
  deps: HostEngineDeps,
): Promise<{ removed: string[]; failed: string[] }> {
  if (!usesPrivateNetwork(spec) || !spec.access.tailscale)
    throw new Error(`host ${spec.id} does not use Tailscale access`);
  if (!names.length) throw new Error("tailnet cleanup needs at least one name");
  const opened = await openHostStack(spec, deps);
  const result = await removeNamedDevices(
    names,
    {
      fetch: deps.fetch,
      clientId:
        opened.secrets[secretName(spec.access.tailscale.oauthFrom.clientId)]!,
      clientSecret:
        opened.secrets[
          secretName(spec.access.tailscale.oauthFrom.clientSecret)
        ]!,
    },
    { log: deps.log },
  );
  return {
    removed: result.deleted.map((d) => d.name),
    failed: result.failed.map((d) => d.name),
  };
}

/** The live tailnet policy, read with the host's own OAuth client (`setup tailnet-policy --check`). */
export async function tailnetPolicyOf(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<Record<string, unknown>> {
  if (!usesPrivateNetwork(spec) || !spec.access.tailscale)
    throw new Error(`host ${spec.id} does not use Tailscale access`);
  const opened = await openHostStack(spec, deps);
  return readTailnetPolicy({
    fetch: deps.fetch,
    clientId:
      opened.secrets[secretName(spec.access.tailscale.oauthFrom.clientId)]!,
    clientSecret:
      opened.secrets[secretName(spec.access.tailscale.oauthFrom.clientSecret)]!,
  });
}

/** Resource types every stack carries regardless of program: the stack itself and providers. */
const STACK_INFRASTRUCTURE_TYPE = /^pulumi:(pulumi:Stack|providers:)/;

/** The logical name is the URN's last `::` segment (`urn:pulumi:<stack>::<project>::<type>::<name>`). */
export function urnLogicalName(urn: string): string {
  return urn.slice(urn.lastIndexOf("::") + 2);
}

/**
 * REFUSE a stack this program did not build. A `host up` / `plan host` /
 * `host converge` / `host down` against a checkpoint some other program wrote
 * would preview replacing (or destroy) a running host under everyone's
 * containers. The test is structural rather than by name: every resource in
 * the export must be one of the logical names `layout.ts` would declare for
 * this spec (the stack and provider resources excepted). An empty stack — a
 * fresh `stack init` — passes; a stack holding a `hcloud:index/server:Server`
 * under a foreign logical name does not.
 */
export function assertStackOwned(
  spec: HostSpec,
  stackName: string,
  exported: { resources: ExportedResource[] },
): void {
  // The program's names, and the runtime's where the host's stack declares it (runtime/compose/).
  const ours = new Set([
    ...programLogicalNames(spec),
    ...composeHostNames(spec),
  ]);
  // A spec with a provider module of the owner's may hold what that module
  // named `custom-…`; no other spec may.
  const custom = usesCustomProvider(spec);
  const foreign = exported.resources.filter((r) => {
    if (STACK_INFRASTRUCTURE_TYPE.test(r.type)) return false;
    const name = urnLogicalName(r.urn);
    return !ours.has(name) && !(custom && name.startsWith(CUSTOM_NAME_PREFIX));
  });
  if (foreign.length === 0) return;
  const examples = foreign
    .slice(0, 3)
    .map((r) => `${r.type} \`${urnLogicalName(r.urn)}\``)
    .join(", ");
  throw new Error(
    `stack ${stackName} holds ${foreign.length} resource(s) this program did not create (e.g. ${examples}); ` +
      `this is another program's checkpoint. The factory builds host ${spec.id} fresh and never adopts one.`,
  );
}

/** Preview + the DNS gate. Returns the steps for the caller's summary. */
export async function gatedPreview(
  stack: StackHandle,
  deps: HostEngineDeps,
): Promise<Step[]> {
  const { steps, unchanged } = await stack.preview();
  const gate = assertNoDnsDeletions({
    steps,
    allowDeletion: deps.env.ALLOW_DNS_DELETION,
    allowEmpty:
      deps.env.ALLOW_EMPTY_PREVIEW ??
      (unchanged ? "the diff was read and nothing changes" : undefined),
  });
  for (const l of gate.lines) deps.log(l);
  if (!gate.ok) throw new Error(`DNS gate refused: ${gate.reason}`);
  return steps;
}

// ── Converge (runner-side half) ──────────────────────────────────────────────

export interface ConvergeTarget {
  serverIp: string;
  tunnelId?: string | undefined;
}

export function targetFromOutputs(
  spec: HostSpec,
  outputs: Record<string, unknown>,
): ConvergeTarget {
  const serverIp =
    machineProvider(spec).staticAddress(spec) ?? outputs.serverIp;
  if (typeof serverIp !== "string" || serverIp === "" || serverIp === "0.0.0.0")
    throw new Error(
      `stack output serverIp is empty — did \`host up\` succeed?`,
    );
  const tunnelId = outputs.tunnelId;
  if (
    ingressProvider(spec).requiresTunnelId &&
    (typeof tunnelId !== "string" || tunnelId === "")
  )
    throw new Error(
      `stack output tunnelId is empty but ingress is ${spec.ingress.provider}`,
    );
  return { serverIp, ...(typeof tunnelId === "string" ? { tunnelId } : {}) };
}

/** Probe script: prints the backend state and advertised DNS label, tab-separated. */
export const TAILSCALE_PROBE = `tailscale status --json 2>/dev/null | jq -r '[.BackendState // "unknown", ((.Self.DNSName // .Self.HostName // "") | split(".")[0])] | @tsv' 2>/dev/null || echo unknown`;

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

/**
 * The host id a fleet's `host` names: the id of an inline spec, or the file name of a `host.ref`
 * (`./hosts/<id>.yml`, `repo:<owner>/<repo>@<ref>:hosts/<id>.yml`: `hosts/<id>.yml` is where
 * `--host <id>` reads). Absent for a fleet that names no server yet, which
 * `gatewayReposFor` refuses.
 */
function fleetHostId(host: Fleet["host"] | undefined): string | undefined {
  if (host === undefined) return undefined;
  if (typeof host === "object") return host.id;
  return path.basename(host.replace(/^.*:/, "")).replace(/\.ya?ml$/, "");
}

/**
 * The repositories that gate sign-in for this converge, or the refusal naming what is missing.
 * Who may sign in is stated by the fleet of THIS host: a converge handed another host's fleet
 * (a stray `--fleet`, a checkout of another repository) would silently replace the gate with
 * that fleet's repositories, so it is refused before anything is opened.
 */
function gatewayReposFor(spec: HostSpec, opts: HostVerbOptions) {
  if (!opts.fleet)
    throw new Error(
      `host ${spec.id} has a \`gateway:\` block, and gateway admits people by push access to the fleet's repositories — pass --fleet <${FLEET_FILE}> (default ./${FLEET_FILE})`,
    );
  const all = opts.fleet.hosts
    ? Object.values(opts.fleet.hosts).map((h) => fleetHostId(h))
    : [fleetHostId(opts.fleet.host)];
  const named =
    all.length === 1 ? all[0] : all.includes(spec.id) ? spec.id : all[0];
  if (named !== undefined && named !== spec.id)
    throw new Error(
      `the fleet given runs on host \`${named}\`, but this converge is for host \`${spec.id}\`: gateway admission is derived from the fleet of the host being converged (its own ${FLEET_FILE}), never from another manifest — pass that host's fleet with --fleet`,
    );
  const repos = gatewayRepos(opts.fleet, spec.gateway?.admit);
  if (opts.fleet.host === undefined && opts.fleet.hosts === undefined)
    throw new ActionNeededError(noHostYet(FLEET_FILE));
  return repos;
}

function hostSshTarget(
  spec: HostSpec,
  secrets: Record<string, string>,
  target: ConvergeTarget,
  hostKey: HostKeyPolicy,
): SshTarget {
  const machine = machineProvider(spec);
  if (spec.transport.provider === "local")
    return {
      host: "localhost",
      user: machine.sshUser(spec),
      privateKey: "",
      hostKey,
      transport: "local",
      containerEngine: containerEngineOf(spec).id,
    };
  return {
    host: target.serverIp,
    user: machine.sshUser(spec),
    privateKey: secrets[secretName(sshSettings(spec).privateKey)]!,
    hostKey,
  };
}

/**
 * What a connection to this host checks the host's key against (host/hostkey.ts).
 *
 * The recorded key is read from the orchestrator's own store on every call,
 * never taken from a resolved set: a verb that resolved only the ssh names (host
 * diagnostics, a container verb) must be pinned too. An unreadable store is an
 * error, not a first use — a pin that quietly turns into "trust whatever
 * answers" when the store cannot be read is no pin.
 *
 * `rekey` is the deliberate replacement (`host trust`, and a `host up` that
 * is creating or replacing the server): the recorded key is not used, the key
 * the next connection sees is recorded in its place, and `expect` (an
 * OpenSSH fingerprint the operator read on the host) must match it first.
 *
 * A recorded `rekey-pending` intent (host-key.machine.ts: a `host up` wrote it before an apply
 * that creates or replaces the server, and did not get to record the new key) is honoured like
 * that run's own rekey. Any other key change is refused.
 */
async function hostKeyPolicy(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: { rekey?: boolean; expect?: string; strictRecord?: boolean } = {},
): Promise<HostKeyPolicy> {
  // A host that is this machine has no ssh server to check: nothing is read or recorded.
  if (spec.transport.provider === "local") return { alias: spec.id };
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  let recorded: string | undefined;
  if (!opts.rekey) {
    recorded = await recordedHostKey(spec, provider);
    if (recorded !== undefined) {
      const p = parseHostKeyLine(recorded)!;
      const line = `${p.alias} ${p.type} ${p.key}`;
      if (hostKeyEffects(hostKeyStateOf(recorded), "connect").includes("pin")) {
        deps.log(
          `ssh: host key ${hostKeyFingerprint(line)} (recorded in ${provider.describe()})`,
        );
        return { alias: spec.id, line };
      }
      deps.log(
        `ssh: an earlier run planned to replace ${spec.id} and did not record the new server's key — the key this connection sees is recorded in place of ${hostKeyFingerprint(line)}`,
      );
    }
  }
  return {
    alias: spec.id,
    record: async (line) => {
      const fp = hostKeyFingerprint(line);
      if (opts.expect && opts.expect !== fp)
        throw new HostKeyMismatch(spec.id, fp, opts.expect);
      try {
        if (!provider.set)
          throw new Error(`${provider.describe()} has no write path`);
        await provider.set(HOST_KEY_SECRET, line);
      } catch (e) {
        if (opts.strictRecord) throw e;
        deps.log(
          `warning: the host key ${fp} could not be recorded (${(e as Error).message}) — this run is pinned to it, the next one will trust on first use again; set ${HOST_KEY_SECRET} to \`${line}\` with \`hq secrets set\``,
        );
        return;
      }
      deps.log(
        `ssh: first connection to ${spec.id} — recorded host key ${fp} in ${provider.describe()}; every later connection is checked against it (compare it with \`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\` on the host)`,
      );
    },
  };
}

/** The stored host key line, checked to be this host's; undefined when none is stored. */
async function recordedHostKey(
  spec: HostSpec,
  provider: ReturnType<typeof secretsProvider>,
): Promise<string | undefined> {
  let recorded: string | undefined;
  try {
    recorded = (await provider.resolve([HOST_KEY_SECRET]))[HOST_KEY_SECRET];
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
  }
  if (recorded === undefined) return undefined;
  const p = parseHostKeyLine(recorded);
  if (!p || p.alias !== spec.id)
    throw new Error(
      `host ${spec.id}: the stored ${HOST_KEY_SECRET} in ${provider.describe()} is not a \`${spec.id} ssh-ed25519 <key>\` line — fix it, or record the host's key again with \`hq host trust --host ${spec.id}\``,
    );
  return recorded;
}

/**
 * Record, BEFORE an apply that creates or replaces the server, that the recorded key is about to
 * be void (host-key.machine.ts `replace_planned`): ONE write of the stored line with the intent
 * after it. The run that applies records the new key (the plain line, which clears the intent);
 * a run that dies first leaves the intent for the next connection to honour. Nothing is written
 * when no key is recorded (the first connection records one anyway) or the intent is there.
 */
async function recordRekeyIntent(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<void> {
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const recorded = await recordedHostKey(spec, provider);
  if (
    !hostKeyEffects(hostKeyStateOf(recorded), "replace_planned").includes(
      "write-intent",
    )
  )
    return;
  if (!provider.set)
    throw new Error(
      `host ${spec.id}: ${provider.describe()} has no write path, so the replacement of the server cannot be recorded before it is applied`,
    );
  await provider.set(HOST_KEY_SECRET, withRekeyIntent(recorded!));
  deps.log(
    `host up: the server is about to be replaced — recorded in ${provider.describe()} that its key ${hostKeyFingerprint(recorded!)} is void until the new one is recorded`,
  );
}

/** How long the tailnet address gets to answer ssh before the public fallback: 6 × 5 s. */
export const TAILNET_SSH_ATTEMPTS = 6;
export const TAILNET_SSH_DELAY_MS = 5_000;

export interface ResolvedSshTarget {
  target: SshTarget;
  /** `tailnet` when the host is reached on its tailnet address, `local` when it is this machine, `public` otherwise. */
  via: "tailnet" | "public" | "local";
  /** Leave the tailnet if this call joined it (a no-op otherwise). Every verb calls it when done. */
  leave(): Promise<void>;
}

/**
 * Where ssh goes: a host with `access.provider: tailscale` is
 * reached on its TAILNET address — the runner joins for the length of the
 * job (host/tailnet.ts) — so its public TCP/22 can be closed
 * (providers/machine/hetzner.ts). When the tailnet is not usable from here
 * the public address is tried and the log says why; with the firewall
 * closed that ssh fails, by name, instead of silently reaching a port that
 * should not exist. An existing server and a host with no tailnet keep their address.
 */
export async function resolveSshTarget(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Record<string, string>,
  target: ConvergeTarget,
  hostKeyOpts: {
    rekey?: boolean;
    expect?: string;
    strictRecord?: boolean;
  } = {},
): Promise<ResolvedSshTarget> {
  const base = hostSshTarget(
    spec,
    secrets,
    target,
    await hostKeyPolicy(spec, deps, hostKeyOpts),
  );
  if (base.transport === "local")
    return { target: base, via: "local", leave: async () => {} };
  if (!usesPrivateNetwork(spec))
    return { target: base, via: "public", leave: async () => {} };
  const ts = spec.access.tailscale!;
  const unresolved = tailnetClientSecretNames(spec).filter((n) => !secrets[n]);
  if (unresolved.length)
    // A caller that resolved too few names, never an operator error: the
    // exchange would run with the literal string "undefined" and Tailscale
    // would answer 401, which reads like a broken client.
    throw new Error(
      `resolveSshTarget: the Tailscale OAuth client is not in the resolved secrets (${unresolved.join(", ")}) — resolve sshAccessSecretNames(spec)`,
    );
  const client = {
    fetch: deps.fetch,
    clientId: secrets[secretName(ts.oauthFrom.clientId)]!,
    clientSecret: secrets[secretName(ts.oauthFrom.clientSecret)]!,
  };
  const session: TailnetSession = await openTailnetSession(spec, {
    cli: deps.tailscale ?? defaultTailscaleCli(deps.env),
    // Ephemeral first; a tailnet that refuses ephemeral keys gets a
    // single-use non-ephemeral one, and the device is deleted after the job.
    mint: async () => {
      try {
        return { key: await mintRunnerAuthKey(spec, client), ephemeral: true };
      } catch (e) {
        deps.log(
          `tailnet: ${(e as Error).message} — minting a single-use non-ephemeral key instead (the device is deleted after the job)`,
        );
        return {
          key: await mintRunnerAuthKey(spec, client, { ephemeral: false }),
          ephemeral: false,
        };
      }
    },
    forget: async (node) => {
      const r = await removeNamedDevices([node], client, { log: () => {} });
      if (r.failed.length) throw new Error(`delete failed for ${node}`);
    },
    log: deps.log,
    ...(deps.tailnetWait ?? {}),
  });
  if (session.resolution.ok) {
    // The address is known; is sshd REACHABLE through it? A tailnet ACL
    // that does not let the runner's tag reach the host on 22 shows up only
    // here. A short wait, then the public fallback with the reason — never
    // the five-minute wait the real converge gives a booting host.
    const tailnetTarget = { ...base, host: session.resolution.ip };
    try {
      await deps.ssh.waitReady(tailnetTarget, {
        attempts: TAILNET_SSH_ATTEMPTS,
        delayMs: TAILNET_SSH_DELAY_MS,
        log: deps.log,
      });
      return { target: tailnetTarget, via: "tailnet", leave: session.leave };
    } catch (e) {
      // A host that answered with the WRONG key is not a host that does not
      // answer: the public address would only be asked the same question.
      if (e instanceof HostKeyError || e instanceof HostKeyMismatch) {
        await session.leave();
        throw e;
      }
      deps.log(
        `tailnet: ${session.resolution.ip} does not answer ssh (${(e as Error).message}) — the tailnet ACL must let ${ts.tag} reach ${ts.tag} on port 22; trying the public address ${target.serverIp}`,
      );
      await session.leave();
      return { target: base, via: "public", leave: async () => {} };
    }
  }
  deps.log(
    `tailnet: ${session.resolution.reason} — trying the public address ${target.serverIp}${
      spec.machine.firewall.ssh === true
        ? ""
        : " (machine.firewall.ssh is not true, so TCP/22 is closed there once `host up` has applied the firewall)"
    }`,
  );
  return { target: base, via: "public", leave: session.leave };
}

/**
 * Does the spec say TCP/22 is closed to the world, on a cloud this engine firewalls? When not
 * (`ssh: true`, `machine.provider: existing`, a provider that owns no firewall) there is no exposure to reconcile.
 */
function sshExposureIsManaged(spec: HostSpec): boolean {
  return (
    machineProvider(spec).ownsFirewall && spec.machine.firewall.ssh !== true
  );
}

/**
 * The public 22 of a host the spec says is closed, looked at NOW (host/exposure.ts): it never
 * trusts that an earlier run finished its two applies. `close` applies the committed spec when
 * 22 answers and the host is reachable over the tailnet; without it the call only reports.
 * Throws `ExposureError` when 22 is open and cannot be closed.
 */
async function reconcileHostExposure(
  spec: HostSpec,
  deps: HostEngineDeps,
  target: ConvergeTarget,
  input: {
    verb: string;
    tailnetReachable: () => Promise<boolean>;
    close?: () => Promise<void>;
    justApplied?: boolean;
    knownOpen?: boolean;
  },
): Promise<void> {
  if (!sshExposureIsManaged(spec)) return;
  await reconcileExposure({
    verb: input.verb,
    hostId: spec.id,
    serverIp: target.serverIp,
    ...(spec.access.tailscale?.tag ? { tag: spec.access.tailscale.tag } : {}),
    probeTcp: deps.probeTcp ?? defaultProbeTcp,
    settle: deps.exposureSettle ?? DEFAULT_EXPOSURE_SETTLE,
    log: deps.log,
    tailnetReachable: input.tailnetReachable,
    ...(input.close ? { close: input.close } : {}),
    ...(input.justApplied ? { justApplied: true } : {}),
    ...(input.knownOpen ? { knownOpen: true } : {}),
  });
}

/** Apply the committed (closed) spec through an opened stack: the closing half of the exposure reconcile. */
async function applyCommittedFirewall(
  stack: StackHandle,
  deps: HostEngineDeps,
): Promise<void> {
  await gatedPreview(stack, deps);
  assertOutputKeys(await stack.up());
}

/**
 * Converge the host over ssh. Returns how it was reached, which is the live evidence the exposure
 * reconcile uses (`tailnet`: the host answered here over the tailnet, so a closing apply is safe).
 * The caller reconciles the exposure: a converge inside `host up`'s bootstrap runs with 22 open on purpose.
 */
export async function convergeHost(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Record<string, string>,
  target: ConvergeTarget,
  opts: HostVerbOptions = {},
): Promise<{ via: ResolvedSshTarget["via"] }> {
  const resolved = await resolveSshTarget(spec, deps, secrets, target, {
    ...(opts.rekeyHostKey ? { rekey: true } : {}),
  });
  try {
    deps.log(
      resolved.via === "local"
        ? "this machine: no ssh"
        : `ssh: ${resolved.target.user}@${resolved.target.host} (${resolved.via})`,
    );
    await convergeOver(
      spec,
      deps,
      secrets,
      target,
      resolved.target,
      opts,
      resolved.via,
    );
  } finally {
    await resolved.leave();
  }
  return { via: resolved.via };
}

/**
 * What the converge does about the host's own firewall. Loaded only when the
 * host was reached the way the table lets people in: over the tailnet, or on a
 * public 22 the spec itself opens. A converge reached over the public address
 * inside `host up`'s bootstrap leaves the table alone (a table that drops that
 * very connection would be the lock-out the rollback exists for); the next
 * converge, over the tailnet, loads it.
 */
function hostFirewallInput(
  spec: HostSpec,
  via: ResolvedSshTarget["via"],
): { hostFirewall?: { apply: string } | { remove: true } } {
  if (!hostFirewallEnabled(spec))
    return spec.machine.firewall.host === false
      ? { hostFirewall: { remove: true } }
      : {};
  if (via !== "tailnet" && spec.machine.firewall.ssh !== true) return {};
  return { hostFirewall: { apply: renderHostNft(spec) } };
}

async function convergeOver(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Record<string, string>,
  target: ConvergeTarget,
  sshTarget: SshTarget,
  opts: HostVerbOptions,
  via: ResolvedSshTarget["via"],
): Promise<void> {
  await deps.ssh.waitReady(sshTarget, { log: deps.log });

  const tunnelToken = await ingressProvider(spec).convergeSecret(
    spec,
    target,
    (ref) => secrets[secretName(ref)],
    deps.fetch,
  );

  // A node of a gateway cluster runs a client of the tunnel the gateway's name points at, beside
  // the host's own: found by the gateway's name, its token read now, never stored.
  const gatewayTunnel = await ingressProvider(spec).gatewayConvergeSecret(
    spec,
    (ref) => secrets[secretName(ref)],
    deps.fetch,
  );
  const gatewayTunnelToken = gatewayTunnel?.token;
  if (gatewayTunnel)
    await reportGatewayRecord(spec, deps, secrets, gatewayTunnel.dnsTarget);

  let tailscaleAuthKey: string | undefined;
  if (usesPrivateNetwork(spec)) {
    // Mint only when the host is not Running under the exact expected name.
    // A Running suffixed node is a repair case: without a new key, converge
    // would preserve the duplicate forever and MagicDNS would keep resolving
    // the offline exact record.
    const [state = "unknown", currentHostname = ""] = (
      await deps.ssh.run(sshTarget, TAILSCALE_PROBE)
    )
      .trim()
      .split("\t");
    const expectedHostname = tailscaleHostname(spec);
    const needsJoin =
      state !== "Running" || currentHostname !== expectedHostname;
    if (needsJoin) {
      if (state === "Running" && currentHostname !== expectedHostname) {
        deps.log(
          `tailscale on ${target.serverIp}: joined as ${currentHostname}, expected ${expectedHostname} — repairing the hostname`,
        );
      } else {
        deps.log(
          `tailscale on ${target.serverIp}: ${state} — minting a tagged pre-auth key on the runner`,
        );
      }
      deps.log(
        `tailscale on ${target.serverIp}: minting a tagged pre-auth key on the runner`,
      );
      tailscaleAuthKey = await mintHostAuthKey(spec, {
        fetch: deps.fetch,
        clientId:
          secrets[secretName(spec.access.tailscale!.oauthFrom.clientId)]!,
        clientSecret:
          secrets[secretName(spec.access.tailscale!.oauthFrom.clientSecret)]!,
      });
      // The key first: a repair that cannot mint one must not have taken the host off the tailnet.
      // Then remove the entire current/legacy host family before the repair join.
      // Keeping the online suffixed node would make the next exact join become
      // another suffix.
      try {
        const pruned = await removeHostDevicesForRepair(
          spec,
          {
            fetch: deps.fetch,
            clientId:
              secrets[secretName(spec.access.tailscale!.oauthFrom.clientId)]!,
            clientSecret:
              secrets[
                secretName(spec.access.tailscale!.oauthFrom.clientSecret)
              ]!,
          },
          { log: deps.log },
        );
        if (pruned.failed.length)
          deps.log(
            `::warning::${pruned.failed.length} host tailnet device(s) could not be deleted before repair`,
          );
      } catch (e) {
        deps.log(
          `::warning::tailnet host reset failed — duplicate registrations remain (${(e as Error).message})`,
        );
      }
    } else {
      deps.log(
        `tailscale on ${target.serverIp}: already joined as ${tailscaleHostname(spec)}`,
      );
    }
  }

  const files = readHostFiles(deps.engineRoot ?? deps.root);
  // gateway's env values (gateway.ts), resolved on the runner: present
  // exactly when the spec carries a `gateway:` block, so the converge renders
  // the service only then and removes it when the block goes. The GHCR pull
  // token rides along while the image is private (docs/byoc.md v1 limits).
  const admitRepos =
    spec.gateway && !spec.gateway.remote
      ? gatewayReposFor(spec, opts)
      : undefined;
  if (admitRepos)
    deps.log(
      `gateway admission: ${admitRepos.join(", ")} (from the fleet whose host is ${spec.id})`,
    );
  const gatewayValues =
    spec.gateway && !spec.gateway.remote
      ? gatewayEnv(
          spec,
          secrets,
          admitRepos!,
          gatewayConnectServers(opts.connect ?? []),
          spec.gateway.admit,
          opts.fleet
            ? coordinationRepo(opts.fleet)?.slug.toLowerCase()
            : undefined,
        )
      : undefined;
  if (hostServesApp(spec) && !appRoutedByTraefik(spec))
    // The tailnet device serves the app: no record, no route.
    deps.log(
      `app: this host serves the web app at ${podGateDefaults(spec).appOrigin}, on its tailnet device (${spec.gateway!.host}): there is no record to write`,
    );
  const gateway = gatewayValues
    ? {
        gatewayEnv: gatewayValues,
        ...(spec.image?.pull
          ? { pullToken: secrets[secretName(spec.image.pull.tokenFrom)]! }
          : {}),
      }
    : {};
  const machine = gatewayValues
    ? provisionMachineEgress(spec, deps.env)
    : undefined;
  // This machine's own engine is the user's: refuse, with every reason, before anything is created.
  if (spec.transport.provider === "local")
    await assertEngineFits(spec, (probe) => deps.ssh.run(sshTarget, probe));
  let script = renderConverge({
    spec,
    ...files,
    ...gateway,
    ...(machine ? { machine } : {}),
    ...(tunnelToken !== undefined ? { tunnelToken } : {}),
    ...(gatewayTunnelToken !== undefined ? { gatewayTunnelToken } : {}),
    ...(tailscaleAuthKey !== undefined ? { tailscaleAuthKey } : {}),
    ...(opts.sysbox !== undefined ? { sysbox: opts.sysbox } : {}),
    ...hostFirewallInput(spec, via),
  });
  const firstBoot = machineProvider(spec).firstBootScript(spec);
  if (firstBoot) {
    // No cloud-init ran: install what it would have, ahead of the converge body.
    script = script.replace(
      "set -euo pipefail\n",
      `set -euo pipefail\n${firstBoot}`,
    );
  }
  // Everything the script carries is a value the remote output may echo (a
  // deploy printing its config, a failed command quoting its input): hold it all,
  // and mask each streamed line on the way out.
  sharedMasker.add([
    ...Object.values(secrets),
    ...(gatewayValues ? gatewaySecretValues(gatewayValues) : []),
    tunnelToken,
    gatewayTunnelToken,
    tailscaleAuthKey,
  ]);
  const converged = await deps.ssh.run(sshTarget, script, {
    log: sharedMasker.wrapLog(deps.log),
  });
  // The converge stops when the app does not answer, so its name moves only to one that does.
  const names = {
    spec,
    secrets,
    fetch: deps.fetch,
    log: deps.log,
    target:
      gatewayTunnel?.dnsTarget ??
      ingressProvider(spec).dnsTarget(target.tunnelId, target.serverIp),
  };
  await publishAppRecord(names);
  await publishToolsRecord({ ...names, gone: goneToolsName(converged) });
  // The host's own firewall, if the converge loaded one: it stands only once a
  // FRESH connection has reached the host with it in force (host-firewall.ts).
  const firewall = await settleHostFirewall(parseHostFirewall(converged), {
    hostId: spec.id,
    ssh: deps.ssh,
    target: sshTarget,
    log: deps.log,
  });
  // ... and tested the way a pod's developer would try it: from a container.
  if (firewall === "confirmed")
    await probeHostFirewall({
      hostId: spec.id,
      ssh: deps.ssh,
      target: sshTarget,
      log: deps.log,
    });

  if (usesPrivateNetwork(spec)) {
    try {
      const pruned = await pruneStaleHostDevices(
        spec,
        {
          fetch: deps.fetch,
          clientId:
            secrets[secretName(spec.access.tailscale!.oauthFrom.clientId)]!,
          clientSecret:
            secrets[secretName(spec.access.tailscale!.oauthFrom.clientSecret)]!,
        },
        { now: deps.now(), log: deps.log },
      );
      if (pruned.failed.length)
        deps.log(
          `::warning::${pruned.failed.length} stale tailnet device(s) could not be deleted`,
        );
    } catch (e) {
      deps.log(
        `::warning::tailnet prune failed — orphaned device records remain (${(e as Error).message})`,
      );
    }
  }
}

/**
 * What a converge says about the gateway's public name on a node of a cluster: the shared tunnel it
 * runs a client of, and whether the name's record points at that tunnel. A record that points
 * elsewhere (or is not there yet) is a warning, never a stop: the owner's `host up` writes it.
 */
async function reportGatewayRecord(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Record<string, string>,
  target: { type: string; content: string },
): Promise<void> {
  const name = gatewayTunnelName(spec.gateway!.host);
  const named = spec.gateway!.cluster!.tunnelOwner;
  // Only a replica has another host to name: the owner writes the record itself.
  const owner = named === spec.id ? undefined : named;
  deps.log(
    `gateway ${spec.gateway!.host}: running a client of the shared tunnel ${name} (${owner ? `owned by ${owner}` : "owned by this host"})`,
  );
  const read = dnsProvider(spec).readHostRecord;
  if (!read) return;
  let record: { type: string; content: string } | undefined;
  try {
    record = await read(spec, secrets, deps.fetch, spec.gateway!.host);
  } catch (e) {
    deps.log(
      `::warning::gateway ${spec.gateway!.host}: its DNS record could not be read (${(e as Error).message})`,
    );
    return;
  }
  if (
    record &&
    record.type === target.type &&
    record.content === target.content
  )
    deps.log(
      `gateway ${spec.gateway!.host}: the name points at the shared tunnel (${record.content})`,
    );
  else
    deps.log(
      `::warning::gateway ${spec.gateway!.host}: ${record ? `the name points at ${record.content}, not at the shared tunnel ${target.content}` : "the name has no DNS record yet"}${owner ? `; \`hq host up --host ${owner}\` writes it` : ""}`,
    );
}

/**
 * A replica of a gateway's tunnel needs that tunnel to exist before anything is applied for it.
 * Refused BEFORE the stack is opened, naming the host to bring up first. Every other host passes.
 */
async function assertGatewayTunnelExists(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<void> {
  if (tunnelRole(spec) !== "replica") return;
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const token = secretName(spec.ingress.tokenFrom!);
  const held = await provider.resolve([token]);
  await ingressProvider(spec).gatewayConvergeSecret(
    spec,
    (ref) => held[secretName(ref)],
    deps.fetch,
  );
}

// ── Verbs ────────────────────────────────────────────────────────────────────

/**
 * The host root keypair is MINTED ON THE RUNNER by `host up` itself, before
 * the first apply, and stored in the secrets provider under the two names
 * `transport.ssh.keyFrom` spells (nothing is seeded from a
 * previous host, and no operator ever handles the private half). A pair
 * that is already there is left alone — rotation is `orchestrator secrets set`
 * on both names, deliberately; and HALF a pair is refused rather than
 * completed, because a fresh public key beside an old private one would
 * lock the runner out of the box it just built.
 */
export async function ensureHostKeypair(
  spec: HostSpec,
  deps: Pick<HostEngineDeps, "keygen" | "log">,
  provider: SecretsProvider,
): Promise<"present" | "minted" | "none"> {
  // A host on this machine is reached with no ssh, so it has no key pair to hold.
  if (spec.transport.provider === "local") return "none";
  const priv = secretName(sshSettings(spec).privateKey);
  const pub = secretName(sshSettings(spec).publicKey);
  let missing: readonly string[];
  try {
    await provider.resolve([priv, pub]);
    return "present";
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
    missing = e.missing;
  }
  if (missing.length !== 2)
    throw new ActionNeededError(
      `host ${spec.id}: ${missing[0]} is not set in ${provider.describe()} but its other half is — half a keypair is refused (a minted replacement would not open the host). Set both with \`hq secrets set\`, or unset both to have \`hq host up\` mint a fresh pair.`,
    );
  if (!machineProvider(spec).createsServer)
    throw new ActionNeededError(
      `host ${spec.id}: machine.provider is ${spec.machine.provider}, so the root key is the one already on your machine — store both halves in ${provider.describe()} first, then run the verb again: \`hq secrets set ${priv} --host <host spec> < private-key-file\` and \`hq secrets set ${pub} --host <host spec> < public-key-file\` (the engine mints keys only for hosts it creates)`,
    );
  if (!provider.set)
    throw new Error(
      `host ${spec.id}: ${priv}/${pub} are not set and ${provider.describe()} has no write path — run \`ssh-keygen -t ed25519 -N '' -C factory-host-${spec.id} -f host-key\` and add both halves where the provider is edited`,
    );
  deps.log(
    `host ${spec.id}: no root keypair in ${provider.describe()} — minting an ed25519 pair on the runner`,
  );
  const pair = await (deps.keygen ?? defaultKeygen)(`factory-host-${spec.id}`);
  await provider.set(priv, pair.privateKey);
  await provider.set(pub, pair.publicKey);
  deps.log(
    `host ${spec.id}: stored ${priv} + ${pub} in ${provider.describe()}`,
  );
  return "minted";
}

export async function hostUp(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: HostVerbOptions = {},
): Promise<Record<string, unknown>> {
  // The order is the machine's (`up.machine.ts`).
  const run = phase(hostUpMachine);
  // A machine over its budget is refused before anything is read or created (host/cost.ts).
  run.fire("check");
  assertWithinBudget(spec, "host up");
  // Refused BEFORE the stack is opened: a gateway host with no fleet in hand
  // would otherwise apply the whole host and fail at the converge.
  if (spec.gateway && !spec.gateway.remote) gatewayReposFor(spec, opts);
  await assertGatewayTunnelExists(spec, deps);
  assertStateOutlivesRun(spec, deps.env);
  // Armed BEFORE anything is created, so a run that dies half way through this very call is still
  // covered: the timer is a program on the host that is not a child of this process (host/expiry.ts).
  run.fire("arm");
  if (hasExpiry(spec))
    await armExpiry(spec, deps, opts.ttlSeconds ?? DEFAULT_TTL_SECONDS);
  run.fire("key");
  await ensureHostKeypair(
    spec,
    deps,
    secretsProvider(spec, deps, await openState(spec, deps)),
  );
  run.fire("open");
  await mintToolsSecrets(spec, deps, "host up");
  const opened = await openHostStack(spec, deps, { acquire: true });
  // A machine the program made in this call has a ssh host key the engine has never seen.
  const madeMachine = opened.machine?.created === true;
  // Recorded NOW, before anything that can fail: `acquire` answers `created` once, and a run that dies in the
  // preview or the DNS gate would otherwise leave the old key refusing the new machine for good.
  if (madeMachine) await recordRekeyIntent(spec, deps);

  // A CLOSED firewall (the default under `access: tailscale`) can only be
  // applied to a host the runner reaches over the tailnet. A host that is
  // not there yet — a new server, or one whose tailnet path is broken — gets
  // TWO applies: 22 open for the one converge that joins it, then the
  // committed spec, which closes it. An already-reachable host gets one.
  const bootstrapCapable =
    machineProvider(spec).ownsFirewall &&
    usesPrivateNetwork(spec) &&
    spec.machine.firewall.ssh !== true;
  let reachable = !bootstrapCapable;
  if (bootstrapCapable && hasServer(opened.exported)) {
    const probe = await resolveSshTarget(
      spec,
      deps,
      opened.secrets,
      targetFromOutputs(spec, await opened.stack.outputs()),
    );
    await probe.leave();
    reachable = probe.via === "tailnet";
  }
  if (reachable) {
    run.fire("direct");
    run.fire("apply");
    // The runtime's resources on this machine are read back first: one removed by hand is made again.
    if (declaresComposeRuntime(spec) && opened.exported.resources.length)
      await opened.stack.refresh?.();
    const steps = await gatedPreview(opened.stack, deps);
    if (createsOrReplacesServer(steps)) await recordRekeyIntent(spec, deps);
    const outputs = await opened.stack.up();
    assertOutputKeys(outputs);
    const target = targetFromOutputs(spec, outputs);
    run.fire("converge");
    await convergeHost(
      spec,
      deps,
      opened.secrets,
      target,
      withRekey(opts, steps, deps, madeMachine),
    );
    run.fire("settle");
    // The committed spec was applied just now; the cloud's firewall may still
    // be taking it, and a port that keeps answering fails the verb.
    await reconcileHostExposure(spec, deps, target, {
      verb: "host up",
      tailnetReachable: async () => true,
      close: async () => {},
      justApplied: true,
    });
    return outputs;
  }

  deps.log(
    `host up: ${hasServer(opened.exported) ? `${spec.id} is not reachable over the tailnet` : `${spec.id} is a new host`} — TCP/22 opens for the first converge and the second apply closes it`,
  );
  run.fire("bootstrap");
  const boot = await openHostStack(spec, deps, {
    sshBootstrap: true,
  });
  run.fire("apply");
  const bootSteps = await gatedPreview(boot.stack, deps);
  if (createsOrReplacesServer(bootSteps)) await recordRekeyIntent(spec, deps);
  const bootOutputs = await boot.stack.up();
  assertOutputKeys(bootOutputs);
  const bootTarget = targetFromOutputs(spec, bootOutputs);
  run.fire("converge");
  // The runner can die anywhere from here to the closing apply; whatever
  // happens, the NEXT run finds 22 by looking at it (reconcileHostExposure).
  await convergeHost(
    spec,
    deps,
    boot.secrets,
    bootTarget,
    withRekey(opts, bootSteps, deps),
  );
  // Close 22 ONLY once the host answers over the tailnet from here: a
  // closing apply on a host the tailnet cannot reach is a host nothing can
  // manage. Then 22 stays open, and the verb FAILS: it never ends green.
  run.fire("probe");
  const after = await resolveSshTarget(spec, deps, boot.secrets, bootTarget);
  await after.leave();
  if (after.via !== "tailnet") {
    run.fire("strand");
    await reconcileHostExposure(spec, deps, bootTarget, {
      verb: "host up",
      tailnetReachable: async () => false,
      close: async () => {},
      knownOpen: true,
    });
    // reconcileHostExposure throws for every managed spec; a spec that does not
    // manage 22 has no bootstrap phase, so there is nothing left to close here.
    return bootOutputs;
  }
  run.fire("close");
  const closed = await openHostStack(spec, deps);
  await gatedPreview(closed.stack, deps);
  run.fire("apply");
  const outputs = await closed.stack.up();
  assertOutputKeys(outputs);
  deps.log(`host up: firewall applied — TCP/22 is being closed on ${spec.id}`);
  run.fire("settle");
  await reconcileHostExposure(spec, deps, targetFromOutputs(spec, outputs), {
    verb: "host up",
    tailnetReachable: async () => true,
    close: async () => {},
    justApplied: true,
  });
  return outputs;
}

/**
 * Does this apply CREATE or REPLACE the host's server? Then the key recorded for
 * the old one is void: the run records the new server's key in its place
 * (the only way a recorded key is replaced without `host trust`, and only
 * by a server this engine is itself creating).
 */
export function createsOrReplacesServer(steps: readonly Step[]): boolean {
  const server = logicalNames().server;
  return steps.some(
    ([op, , urn]) =>
      urnLogicalName(urn) === server &&
      (op === "create" || op === "replace" || op === "create-replacement"),
  );
}

function withRekey(
  opts: HostVerbOptions,
  steps: readonly Step[],
  deps: Pick<HostEngineDeps, "log">,
  madeMachine = false,
): HostVerbOptions {
  if (!createsOrReplacesServer(steps) && !madeMachine) return opts;
  deps.log(
    madeMachine
      ? "host up: the program made this machine in this call — its host key is recorded in place of any earlier one"
      : "host up: this apply creates or replaces the server — its host key is recorded in place of any earlier one",
  );
  return { ...opts, rekeyHostKey: true };
}

/** Does the checkpoint hold this program's server resource? */
function hasServer(exported: { resources: ExportedResource[] }): boolean {
  const server = logicalNames().server;
  return exported.resources.some((r) => urnLogicalName(r.urn) === server);
}

export async function hostConverge(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: HostVerbOptions = {},
): Promise<void> {
  // The closing apply below builds the program from the spec as it is now (its place, size and
  // disk), so a machine over its budget is refused before anything is read (host/cost.ts).
  assertWithinBudget(spec, "host converge");
  if (spec.gateway && !spec.gateway.remote) gatewayReposFor(spec, opts);
  await assertGatewayTunnelExists(spec, deps);
  await mintToolsSecrets(spec, deps, "host converge");
  const opened = await openHostStack(spec, deps);
  // Where the runtime is declared as stage resources, Traefik, its network and its file are the
  // host's stack and no longer the converge's: the converge brings them up to date by applying it,
  // read back first as `host up` does, so one removed or changed by hand is made again.
  let outputs: Record<string, unknown>;
  if (declaresComposeRuntime(spec)) {
    if (opened.exported.resources.length) await opened.stack.refresh?.();
    await gatedPreview(opened.stack, deps);
    outputs = await opened.stack.up();
    assertOutputKeys(outputs);
  } else outputs = await opened.stack.outputs();
  const target = targetFromOutputs(spec, outputs);
  const { via } = await convergeHost(spec, deps, opened.secrets, target, opts);
  // Level-triggered: a bootstrap firewall a dead runner left open is closed here,
  // when this run just reached the host over the tailnet, and a port that cannot
  // be closed fails the verb (host/exposure.ts).
  await reconcileHostExposure(spec, deps, target, {
    verb: "host converge",
    tailnetReachable: async () => via === "tailnet",
    close: () => applyCommittedFirewall(opened.stack, deps),
  });
}

/** The read-only report of `host diagnostics`; the one line that differs by engine is the user-id remapping. */
const hostDiagnosticsScript = (engine: ContainerEngineId | undefined): string =>
  [
    "# orchestrator host diagnostics: read-only; no service changes",
    "set -uo pipefail",
    "echo 'Log window: last 24 hours; filtered output; sensitive fields redacted'",
    // What the host exposes: the kernel knobs the converge pins, every TCP
    // listener bound to a public address (the Hetzner firewall is not visible
    // from the box, so this is the list an operator checks the rules against),
    // and whether the tailnet is up. Addresses only, never a credential.
    "echo '--- host surface ---'",
    'echo "mptcp=$(sysctl -n net.mptcp.enabled 2>/dev/null || echo n/a)"',
    // The root filesystem and what Docker holds on it: a full disk takes the
    // gateway's SQLite down while /healthz still answers.
    'df -Pm / 2>/dev/null | awk \'NR==2{print "disk-root-free-mb=" $4 " disk-root-used=" $5}\'',
    "docker system df 2>/dev/null | sed 's/^/docker-df: /'",
    // Whether the engine remaps user ids (`security.userns`): `docker info` lists `name=userns` when it does.
    `echo "docker-userns=$(${usernsProbe(engine)})"`,
    "echo \"public-tcp-listeners=$(ss -tlnH 2>/dev/null | awk '{print $4}' | grep -E '^(0\\.0\\.0\\.0|\\*|\\[::\\]):' | sed -E 's/^.*://' | sort -un | tr '\\n' ',' | sed 's/,$//')\"",
    'echo "tailscale=$(tailscale status --json 2>/dev/null | jq -r \'.BackendState // "unknown"\' 2>/dev/null || echo unknown) tailscale-ssh=$(tailscale status --json 2>/dev/null | jq -r \'(.Self.CapMap // {}) | has("ssh") | if . then "on" else "off" end\' 2>/dev/null || echo unknown)"',
    // What a reboot must bring back with no converge run (the reboot drill): the host's own firewall table and the unit that loads
    // it, Traefik on every project's own network, and each pod's two chains,
    // which its `net` container installs again at every start.
    "echo '--- isolation: what a restart must bring back on its own ---'",
    'echo "boot=$(uptime -s 2>/dev/null || echo unknown)"',
    `fw_enabled=$(systemctl is-enabled ${HOST_FIREWALL_UNIT} 2>/dev/null | head -n 1)`,
    `fw_active=$(systemctl is-active ${HOST_FIREWALL_UNIT} 2>/dev/null | head -n 1)`,
    `echo "host-firewall unit=\${fw_enabled:-absent}/\${fw_active:-unknown} table-lines=$(nft list table inet ${HOST_FIREWALL_TABLE} 2>/dev/null | wc -l)"`,
    `traefik_nets=" $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' ${TRAEFIK_CONTAINER} 2>/dev/null || true)"`,
    `for n in $(docker network ls --filter label=${FRONT_LABEL}=1 --format '{{.Name}}' 2>/dev/null); do`,
    '  case "$traefik_nets" in *" $n "*) echo "front-network=$n traefik=joined" ;; *) echo "front-network=$n traefik=MISSING" ;; esac',
    "done",
    "for c in $(docker ps -a --format '{{.Names}}' | grep -E -- '-net-1$'); do",
    "  ssh_rules=$(docker exec \"$c\" iptables -S FACTORY_SSH_IN 2>/dev/null | grep -c -- '-A FACTORY_SSH_IN' || true)",
    "  egress_rules=$(docker exec \"$c\" iptables -S FACTORY_EGRESS 2>/dev/null | grep -c -- '-A FACTORY_EGRESS' || true)",
    '  echo "pod-net=$c state=$(docker inspect -f \'{{.State.Status}}\' "$c" 2>/dev/null || echo unknown) started=$(docker inspect -f \'{{.State.StartedAt}}\' "$c" 2>/dev/null || echo unknown) ssh-guard-rules=${ssh_rules:-0} egress-rules=${egress_rules:-0}"',
    "done",
    "docker ps -a --format 'container={{.Names}} status={{.Status}}' 2>/dev/null | sort || true",
    "for c in traefik cloudflared gateway; do",
    '  docker inspect --format \'container={{.Name}} status={{.State.Status}} restarts={{.RestartCount}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}\' "$c" 2>/dev/null || echo "container=$c status=not-found"',
    "done",
    "emit_filtered_logs() {",
    '  c="$1"',
    '  pattern="$2"',
    '  if ! docker inspect "$c" >/dev/null 2>&1; then echo "container=$c status=not-found"; return; fi',
    '  echo "--- $c matching logs (last 24h) ---"',
    '  docker logs --since 24h --timestamps "$c" 2>&1 | grep -Ei "$pattern" | sed -E \'/\\/broker\\/git-credential\\?(probe=1&)?repo=[^& "]+/{s#(/broker/git-credential)\\?(probe=1&)?repo=([^& "]+)[^ "]* HTTP/#\\1?\\2repo=\\3 HTTP/#g; b redact;}; s#(/broker/git-credential)\\?[^ "]+#\\1?[redacted]#g; :redact; s/"(subject|repo|token|authorization|clientaddr|clienthost)"[[:space:]]*:[[:space:]]*"[^"]*"/"\\1":"[redacted]"/gI; s/^([0-9]{4}-[0-9]{2}-[0-9]{2}T[^ ]+ )[0-9a-fA-F:.]+ /\\1[client-redacted] /; s/(Bearer )[A-Za-z0-9._~+\\/-]+/\\1[redacted]/gI\' | tail -n 80 || true',
    "}",
    "emit_filtered_logs traefik 'broker/git-credential|502|error|failed'",
    "emit_filtered_logs cloudflared 'ERR|error|failed|origin|dial|timeout|502'",
    "emit_filtered_logs gateway 'broker|app|github|error|failed|502'",
    "echo '--- gateway broker decisions (repo/scope/outcome only) ---'",
    'docker logs --since 24h --timestamps gateway 2>&1 | grep -F \'"broker":"credential"\' | sed -nE \'s/^([^ ]+) \\{"broker":"credential","subject":"[^"]*","repo":"([^"]*)","scope":"([^"]*)","outcome":"([^"]*)"\\}$/\\1 broker=credential repo=\\2 scope=\\3 outcome=\\4/p; s/^([^ ]+) \\{"broker":"credential","subject":"[^"]*","repo":null,"scope":"([^"]*)","outcome":"([^"]*)"\\}$/\\1 broker=credential repo=- scope=\\2 outcome=\\3/p\' | tail -n 80 || true',
    // The egress boundary: per pod, whether net's lockdown chain is
    // in place, and the proxy's last decisions — hosts and verdicts only; a
    // proxy token or a bearer in a log line is redacted.
    "echo '--- pod egress: lockdown chain and the last proxy decisions (last 24h) ---'",
    "for c in $(docker ps --format '{{.Names}}' | grep -E -- '-net-1$'); do",
    "  chain=$(docker exec \"$c\" iptables -S FACTORY_EGRESS 2>/dev/null | grep -c -- '-A FACTORY_EGRESS' || true)",
    '  echo "net=$c egress-lockdown-rules=${chain:-0}"',
    "done",
    "for c in $(docker ps -a --format '{{.Names}}' | grep -E -- '-egress-1$'); do",
    '  echo "--- egress proxy $c ($(docker inspect --format \'{{.State.Status}}\' "$c" 2>/dev/null || echo unknown)) ---"',
    // Per host, what the proxy decided (allowed / refused / upstream status),
    // then the last refusals and non-2xx answers in full — the allowed traffic
    // is the bulk of the log and would push a refusal out of the tail.
    // The non-JSON lines (startup, errors) follow.
    "  docker logs --since 24h \"$c\" 2>&1 | grep '^{' | jq -r 'select(.audit != null) | \"\\(.audit.host) \\(.audit.action) \\(.audit.status_code // \"-\")\"' 2>/dev/null | sort | uniq -c | sort -rn | sed 's/^/egress-decisions: /' | head -n 40 || true",
    "  echo '--- refused or non-2xx (last 40) ---'",
    '  docker logs --since 24h "$c" 2>&1 | grep \'^{\' | jq -c \'select(.audit != null and ((.audit.action != "allow") or ((.audit.status_code // 0) >= 400))) | {t: .time, host: .audit.host, method: .audit.method, path: (.audit.path // "" | .[0:120]), action: .audit.action, status: .audit.status_code, refused_by: [(.request_transforms // [])[] | select(.action != "allow") | .name]}\' 2>/dev/null | tail -n 40 || true',
    "  docker logs --since 24h --timestamps \"$c\" 2>&1 | grep -v -E '^[^ ]+ \\{' | grep -Ei 'error|secret|rewrit|fatal' | sed -E 's/proxy-[a-z0-9-]+-[0-9a-f]{24}/proxy-[redacted]/g; s/(Bearer )[A-Za-z0-9._~+\\/-]+/\\1[redacted]/gI' | tail -n 20 || true",
    "done",
    "echo '--- signed read-only probes from live pod member broker.env files ---'",
    "for c in $(docker ps -a --format '{{.Names}}'); do",
    "  if ! docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \"$c\" 2>/dev/null | grep '^FACTORY_POD_ROLE=repo$' >/dev/null; then continue; fi",
    '  service=$(docker inspect --format \'{{index .Config.Labels "com.docker.compose.service"}}\' "$c" 2>/dev/null || echo unknown)',
    "  state=$(docker inspect --format '{{.State.Status}}' \"$c\" 2>/dev/null || echo unknown)",
    "  attempts=0",
    '  while [ "$state" = restarting ] && [ "$attempts" -lt 60 ]; do',
    "    sleep 1",
    "    state=$(docker inspect --format '{{.State.Status}}' \"$c\" 2>/dev/null || echo unknown)",
    "    attempts=$((attempts + 1))",
    "  done",
    '  echo "--- pod member service=$service container=$c state=$state ---"',
    '  if [ "$state" != running ]; then echo broker-probe=skipped-state; continue; fi',
    "  docker exec -u 0 -i \"$c\" sh -s 2>/dev/null <<'FACTORY_BROKER_PROBE' || echo 'broker-probe=exec-failed'",
    "set -eu",
    'f="${FACTORY_BROKER_FILE:-/run/factory/broker.env}"',
    'if [ ! -r "$f" ]; then echo broker-env=missing; exit 0; fi',
    '. "$f"',
    'case "${FACTORY_BROKER_SECRET:-}" in ""|*[!A-Fa-f0-9]*) echo broker-env=invalid-secret; exit 0;; esac',
    'case "${FACTORY_BROKER_SUBJECT:-}" in ""|*[!A-Za-z0-9._:-]*) echo broker-env=invalid-subject; exit 0;; esac',
    'case "${FACTORY_BROKER_REPOS:-}" in ""|*[!A-Za-z0-9_./,-]*|,*|*,|*,,*) echo broker-env=invalid-repos; exit 0;; esac',
    'if [ -z "${FACTORY_BROKER_URL:-}" ]; then echo broker-env=missing-url; exit 0; fi',
    'case "${FACTORY_BROKER_EXPIRY:-}" in *[!0-9a-f.]*) FACTORY_BROKER_EXPIRY="" ;; esac',
    'case "${FACTORY_BROKER_ACCESS_ID:-}${FACTORY_BROKER_ACCESS_SECRET:-}" in *[!A-Za-z0-9._-]*) FACTORY_BROKER_ACCESS_ID="" ;; esac',
    "old_ifs=$IFS; IFS=,; set -- $FACTORY_BROKER_REPOS; IFS=$old_ifs",
    "body_file=$(mktemp)",
    "for repo do",
    ': > "$body_file"',
    "  if response=$({",
    '    printf \'header = "authorization: Bearer %s"\\n\' "$FACTORY_BROKER_SECRET"',
    '    printf \'header = "x-factory-subject: %s"\\n\' "$FACTORY_BROKER_SUBJECT"',
    '    printf \'header = "x-factory-repos: %s"\\n\' "$FACTORY_BROKER_REPOS"',
    '    if [ -n "${FACTORY_BROKER_EXPIRY:-}" ]; then printf \'header = "x-factory-expiry: %s"\\n\' "$FACTORY_BROKER_EXPIRY"; fi',
    '    if [ -n "${FACTORY_BROKER_ACCESS_ID:-}" ] && [ -n "${FACTORY_BROKER_ACCESS_SECRET:-}" ]; then',
    '      printf \'header = "CF-Access-Client-Id: %s"\\n\' "$FACTORY_BROKER_ACCESS_ID"',
    '      printf \'header = "CF-Access-Client-Secret: %s"\\n\' "$FACTORY_BROKER_ACCESS_SECRET"',
    "    fi",
    '  } | curl -sS -m 10 -D - -o "$body_file" -w \'\\n%{http_code}\\n\' -X POST --config - "${FACTORY_BROKER_URL}?probe=1&repo=${repo}" 2>/dev/null); then',
    "    status=$(printf '%s\\n' \"$response\" | tail -n 1)",
    '    stage=$(printf \'%s\\n\' "$response" | awk \'tolower($1) == "x-factory-broker-stage:" { gsub(/\\r/, "", $2); print $2 }\' | tail -n 1)',
    '    detail=$(printf \'%s\\n\' "$response" | awk \'tolower($1) == "x-factory-broker-detail:" { sub(/^[^:]*: */, ""); gsub(/\\r/, ""); print }\' | tail -n 1)',
    '    printf \'repo=%s status=%s stage=%s\\n\' "$repo" "$status" "${stage:-none}"',
    '    if [ -n "$detail" ]; then printf \'  detail=%s\\n\' "$detail"; fi',
    '    if [ "$status" != 204 ]; then',
    '      ctype=$(printf \'%s\\n\' "$response" | awk \'tolower($1) == "content-type:" { gsub(/\\r/, "", $2); print $2 }\' | tail -n 1)',
    "      printf '  content-type=%s body=%s\\n' \"${ctype:-none}\" \"$(head -c 300 \"$body_file\" | tr -c '[:print:]' ' ')\"",
    "    fi",
    "  else",
    "    printf 'repo=%s status=000 stage=none\\n' \"$repo\"",
    "  fi",
    "done",
    "FACTORY_BROKER_PROBE",
    "done",
    "echo '--- read-only pod member branch and gateway wiring ---'",
    "for c in $(docker ps -a --format '{{.Names}}'); do",
    "  if ! docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \"$c\" 2>/dev/null | grep '^FACTORY_POD_ROLE=repo$' >/dev/null; then continue; fi",
    '  service=$(docker inspect --format \'{{index .Config.Labels "com.docker.compose.service"}}\' "$c" 2>/dev/null || echo unknown)',
    "  state=$(docker inspect --format '{{.State.Status}}' \"$c\" 2>/dev/null || echo unknown)",
    '  echo "--- pod member service=$service container=$c state=$state ---"',
    '  if [ "$state" != running ]; then echo member-check=skipped-state; continue; fi',
    "  docker exec -i \"$c\" sh -s 2>/dev/null <<'FACTORY_COORD_CHECK' || echo 'member-check=exec-failed'",
    "set -eu",
    'manifest="${FACTORY_MANIFEST:-}"',
    'if [ -z "$manifest" ] || [ ! -r "$manifest" ]; then echo member-manifest=missing; exit 0; fi',
    "repo_name=$(jq -r '.repo.name // empty' \"$manifest\")",
    "repo_path=$(jq -r '.repo.path // empty' \"$manifest\")",
    "repo_user=$(jq -r '.repo.user // empty' \"$manifest\")",
    'manifest_coordination=$(jq -r \'if .coordination? then "enabled" else "disabled" end\' "$manifest")',
    'if [ -n "$repo_path" ] && [ -n "$repo_user" ] && sudo -u "$repo_user" git -C "$repo_path" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
    '  branch=$(sudo -u "$repo_user" git -C "$repo_path" branch --show-current 2>/dev/null || true)',
    '  [ -n "$branch" ] || branch=detached',
    '  printf \'member=%s branch=%s manifest-coordination=%s\\n\' "${repo_name:-unknown}" "$branch" "$manifest_coordination"',
    "else",
    '  printf \'member=%s branch=missing manifest-coordination=%s\\n\' "${repo_name:-unknown}" "$manifest_coordination"',
    "fi",
    'f="${FACTORY_POD_FILE:-}"',
    'if [ -z "$f" ] || [ ! -r "$f" ]; then echo coordination-record=missing; exit 0; fi',
    "space=$(jq -r '.coordination.space // empty' \"$f\")",
    "repo=$(jq -r '.coordination.path // empty' \"$f\")",
    'if [ -z "$space" ] || [ -z "$repo" ]; then echo coordination=not-configured; exit 0; fi',
    'if [ ! -d "$repo/.git" ]; then echo coordination-repo=missing; fi',
    // What the member's agents will start: the gateway server the shared
    // root's .mcp.json names (never a token: the broker mints one per start).
    "mcp=$(jq -r '.mcpServers.gateway.command // empty' \"${FACTORY_WORKSPACES_DIR:-/workspace}/.mcp.json\" 2>/dev/null || true)",
    "if command -v factory-gateway >/dev/null 2>&1; then client=present; else client=absent; fi",
    'printf \'gateway-workspace=%s mcp=%s client=%s\\n\' "$space" "${mcp:-absent}" "$client"',
    // The coordination servers and skills the agents will see: the shared
    // root's .mcp.json, the agent's user scope and the root's skill links.
    // NAMES only, never a
    // command line or a value (images/workspace/retired.json is what boot
    // removes; these lines are how a host shows it did).
    'root="${FACTORY_WORKSPACES_DIR:-/workspace}"',
    'home=$(getent passwd "$repo_user" | cut -d: -f6)',
    'root_servers=$(jq -r \'[(.mcpServers // {}) | keys[]] | join(",")\' "$root/.mcp.json" 2>/dev/null || echo unreadable)',
    'user_servers=$(jq -r \'[.. | objects | select(has("mcpServers")) | .mcpServers | objects | keys[]] | unique | join(",")\' "$home/.claude.json" 2>/dev/null || echo none)',
    "skills=$(ls -1 \"$root/.claude/skills\" 2>/dev/null | tr '\\n' ',' || true)",
    'printf \'root-mcp-servers=%s user-mcp-servers=%s root-skills=%s\\n\' "${root_servers:-none}" "${user_servers:-none}" "${skills%,}"',
    // The chat agents (factory-start's `chat` window, or `chat-claude`, `chat-codex` and `chat-antigravity`
    // when a pod answers with several; one set per pod): which are there, and each one's last lines -- the
    // runner prints its id, what it answers and why it stopped, never a secret; tokens are redacted anyway.
    "chats=$(sudo -u \"$repo_user\" tmux list-windows -a -F '#S:#W' 2>/dev/null | grep -E ':chat(-claude|-codex|-antigravity)?$' || true)",
    'if [ -n "$chats" ]; then',
    "  for chat in $chats; do",
    "    printf 'chat-window=%s\\n' \"$chat\"",
    "    sudo -u \"$repo_user\" tmux capture-pane -p -J -S -40 -t \"$chat\" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 15 | sed -E 's/(Bearer )[A-Za-z0-9._~+\\/-]+/\\1[redacted]/gI; s/cbt_[A-Za-z0-9_-]+/cbt_[redacted]/g; s/^/chat| /' || true",
    "  done",
    "else",
    "  echo chat-window=absent",
    "fi",
    "FACTORY_COORD_CHECK",
    "done",
    "echo '--- filtered coordination startup markers (last 24h) ---'",
    "for c in $(docker ps -a --format '{{.Names}}'); do",
    "  if ! docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \"$c\" 2>/dev/null | grep '^FACTORY_POD_ROLE=repo$' >/dev/null; then continue; fi",
    "  markers=$(docker logs --since 24h \"$c\" 2>&1 | tr '[:upper:]' '[:lower:]' | grep -Eo 'coordination ready|coordination setup failed|not in this image; skipping coordination|is not a gateway agent label' | sort -u | tr '\\n' ',' || true)",
    '  if [ -n "$markers" ]; then printf \'container=%s coordination-log-markers=%s\\n\' "$c" "${markers%,}"; else echo "container=$c coordination-log-markers=none"; fi',
    "done",
  ].join("\n");

/** The report as a Docker host gets it (the tests read it). */
export const HOST_DIAGNOSTICS_SCRIPT = hostDiagnosticsScript(undefined);

/**
 * Reach a running host to run scripts on it, for a verb that changes no
 * resource (diagnostics, the gateway's data). Unlike openHostStack, this
 * deliberately does not open a stack program or resolve the host's other
 * secrets: it reads the stack's checkpoint and outputs from the state,
 * resolves only what reaching the host needs (the ssh key and the tailnet
 * client), and leaves the tailnet again whatever `fn` does.
 */
export async function withHostShell<T>(
  spec: HostSpec,
  deps: HostEngineDeps,
  verb: string,
  fn: (target: SshTarget) => Promise<T>,
): Promise<T> {
  const state = await openState(spec, deps);
  const driver = infraForHost(spec, state, {
    ...(deps.infraRun ? { run: deps.infraRun } : {}),
  });
  const exported = await driver.exportState();
  assertStackOwned(spec, state.stackName, {
    resources: exported.resources.map((resource) => ({
      urn: resource.urn,
      type: resource.type,
    })),
  });
  const provider = secretsProvider(spec, deps, state);
  const outputs = await outputsWithMachine(
    spec,
    deps,
    provider,
    rootOutputs(exported),
  );
  const target = targetFromOutputs(spec, outputs);
  const sshKeyName = secretName(sshSettings(spec).privateKey);
  // The key AND the tailnet client: reaching the host at all goes through
  // `resolveSshTarget`, which mints the runner's join key with the OAuth
  // client. Resolving the key alone sent `client_id=undefined` to Tailscale
  // (HTTP 401) and the verb fell back to a public 22 that is closed.
  const secrets = await provider.resolve(sshAccessSecretNames(spec));
  if (spec.transport.provider !== "local") {
    const privateKey = secrets[sshKeyName];
    if (!privateKey)
      throw new Error(`host ${spec.id}: SSH key ${sshKeyName} is empty`);
    sharedMasker.add([privateKey]);
  }

  const resolved = await resolveSshTarget(spec, deps, secrets, target);
  let result: T;
  try {
    deps.log(
      resolved.via === "local"
        ? "this machine: no ssh"
        : `ssh: ${resolved.target.user}@${resolved.target.host} (${resolved.via})`,
    );
    await deps.ssh.waitReady(resolved.target, {
      attempts: 3,
      delayMs: 2_000,
    });
    result = await fn(resolved.target);
  } finally {
    await resolved.leave();
  }
  // A verb that only reads or copies: it reports an open 22 and changes nothing.
  await reconcileHostExposure(spec, deps, target, {
    verb,
    tailnetReachable: async () => resolved.via === "tailnet",
  });
  return result;
}

/** Read-only host diagnostics: the script above, its output logged (masked). */
export async function hostDiagnostics(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<void> {
  await withHostShell(spec, deps, "host diagnostics", (target) =>
    deps.ssh.run(target, hostDiagnosticsScript(target.containerEngine), {
      log: sharedMasker.wrapLog(deps.log),
    }),
  );
}

/**
 * `orchestrator host trust --host <id> [--fingerprint SHA256:…]`: record the host's
 * ssh host key DELIBERATELY, replacing the recorded one. For a host that was
 * rebuilt outside `host up` (a changed key is a refusal until then), or a
 * first record the operator wants to make against a fingerprint read on the
 * host. Reads the checkpoint and the ssh names only, like host diagnostics; a
 * key that does not match `--fingerprint` records nothing; a store that cannot
 * be written fails the verb.
 */
export async function hostTrust(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: { fingerprint?: string } = {},
): Promise<{ fingerprint: string; via: ResolvedSshTarget["via"] }> {
  if (opts.fingerprint && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(opts.fingerprint))
    throw new Error(
      `--fingerprint takes the OpenSSH form \`SHA256:<43 characters>\` (\`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\` on the host), not \`${opts.fingerprint}\``,
    );
  if (spec.transport.provider === "local")
    throw new ActionNeededError(
      `host ${spec.id}: this host is the machine the engine runs on, reached with no ssh, so it has no host key to trust`,
    );
  const state = await openState(spec, deps);
  const driver = infraForHost(spec, state, {
    ...(deps.infraRun ? { run: deps.infraRun } : {}),
  });
  const exported = await driver.exportState();
  assertStackOwned(spec, state.stackName, {
    resources: exported.resources.map((resource) => ({
      urn: resource.urn,
      type: resource.type,
    })),
  });
  const provider = secretsProvider(spec, deps, state);
  const target = targetFromOutputs(
    spec,
    await outputsWithMachine(spec, deps, provider, rootOutputs(exported)),
  );
  const secrets = await provider.resolve(sshAccessSecretNames(spec));
  const privateKey = secrets[secretName(sshSettings(spec).privateKey)];
  if (!privateKey)
    throw new Error(
      `host ${spec.id}: SSH key ${secretName(sshSettings(spec).privateKey)} is empty`,
    );
  sharedMasker.add([privateKey]);
  const resolved = await resolveSshTarget(spec, deps, secrets, target, {
    rekey: true,
    strictRecord: true,
    ...(opts.fingerprint ? { expect: opts.fingerprint } : {}),
  });
  try {
    await deps.ssh.waitReady(resolved.target, {
      attempts: 3,
      delayMs: 2_000,
      log: deps.log,
    });
    const line = resolved.target.hostKey.line;
    if (!line)
      throw new Error(
        `host ${spec.id}: the host answered but no key was recorded`,
      );
    return { fingerprint: hostKeyFingerprint(line), via: resolved.via };
  } finally {
    await resolved.leave();
  }
}

/**
 * `orchestrator plan host <id>`: the gated preview, no apply. The keypair check
 * runs here too — the preview's SshKey needs the public half as an input,
 * so on a freshly seeded environment the plan would otherwise fail on a
 * missing secret that `host up` was about to mint anyway. Minting is the
 * ONE side effect a plan has, and it is logged.
 */
export async function hostPlan(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<Step[]> {
  assertWithinBudget(spec, "plan host");
  await ensureHostKeypair(
    spec,
    deps,
    secretsProvider(spec, deps, await openState(spec, deps)),
  );
  const opened = await openHostStack(spec, deps);
  return gatedPreview(opened.stack, deps);
}

class ProtectedResourcesError extends Error {
  constructor(spec: HostSpec, names: string[]) {
    super(
      `hq host down refuses: host ${spec.id} still provides ${names.length} protected resource(s) [${names.join(", ")}].\n` +
        `Data-bearing backends are never destroyed by a host teardown. Run\n` +
        names
          .map((n) => `  hq resources destroy --host ${spec.id} --name ${n}`)
          .join("\n") +
        `\nfor each, then \`hq host down\` again.`,
    );
    this.name = "ProtectedResourcesError";
  }
}

/**
 * `host down` of the host that owns a gateway's tunnel is refused while another host still runs a
 * client of it: the removal deletes the tunnel and the gateway's record, and the name would stop
 * reaching those hosts. A replica counts as down when its stack holds no server. The hosts are read
 * from the folder the owner's spec is in (`hosts/`); a replica's own `host down` removes only that
 * host's client and server, never the tunnel or the record.
 */
async function assertNoReplicasUp(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<void> {
  // Only the owner of a tunnel has replicas to wait for; every other host removes at once.
  if (tunnelRole(spec) !== "owner") return;
  const replicas = replicasOf(spec, specDirOf(spec, deps.root));
  const up: HostSpec[] = [];
  for (const r of replicas) {
    let opened: OpenedStack;
    try {
      opened = await openHostStack(r, deps);
    } catch (e) {
      throw new Error(
        `host down ${spec.id}: ${r.id} runs a client of this host's gateway tunnel and its state could not be read, so it cannot be told whether it is down: ${(e as Error).message}`,
      );
    }
    if (hasServer(opened.exported)) up.push(r);
  }
  if (up.length) throw new Error(ownerDownRefusal(spec, up));
}

/** A server the person already had, reached over ssh: the engine neither made it nor deletes it. */
const isOwnServer = (spec: HostSpec): boolean =>
  !machineProvider(spec).createsServer && spec.transport.provider === "ssh";

/**
 * Stop what `host up` started on a person's own server. A server that no longer answers does not hold
 * the removal up (it may be gone, and its records and state must still go), and the log says what that
 * leaves; a refusal of the script, or a server with another key, does.
 */
async function stopOwnServer(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: { dryRun?: boolean },
): Promise<Step[]> {
  if (opts.dryRun === true) return machineDownSteps(spec);
  let reached = false;
  try {
    await withHostShell(spec, deps, "host down", async (target) => {
      reached = true;
      await deps.ssh.run(target, renderMachineDown(spec), {
        log: sharedMasker.wrapLog(deps.log),
      });
    });
  } catch (e) {
    if (reached || e instanceof HostKeyError || e instanceof HostKeyMismatch)
      throw e;
    deps.log(
      `WARNING: host down ${spec.id}: the server could not be reached (${(e as Error).message.split("\n")[0]}), so nothing on it was stopped. If it still runs, its Traefik and gateway still do too: \`docker ps\` on the server shows them`,
    );
    return [];
  }
  return machineDownSteps(spec);
}

export async function hostDown(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: { dryRun?: boolean } = {},
): Promise<Step[]> {
  // The order of what is removed, and the removal's retry, are the machine's (`down.machine.ts`).
  const run = phase(hostDownMachine);
  run.fire("check");
  // `existing` databases are not stack resources: nothing of theirs is
  // protected, and `host down` has nothing to refuse over.
  const names = [
    ...spec.resources.r2.map((b) => b.name),
    ...spec.resources.upstash
      .filter((d) => !isExistingUpstash(d))
      .map((d) => d.name),
  ];
  if (names.length) throw new ProtectedResourcesError(spec, names);
  // A host that is this machine and whose runtime is NOT declared as stage resources (its engine is
  // Podman) holds no server in its stack: its removal is the services `host up` started.
  const declared = declaresComposeRuntime(spec);
  if (spec.transport.provider === "local" && !declared)
    return machineDown(spec, deps, opts);
  // A host whose runtime is declared as stage resources holds its containers in stages: every
  // pod's stage goes first (`container teardown`), then the images' stage, then the host's stack.
  if (declared) {
    const pods = (
      await deps.ssh.run(machineTarget(spec), podsOnHostScript(spec))
    )
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (pods.length)
      throw new ActionNeededError(
        `host down ${spec.id}: these containers are still provisioned on it; run container teardown for each first: ${[...new Set(pods)].join(", ")}`,
      );
  }
  // The host's own protected records (the gateway's name) must be deletable
  // before the removal: one apply that lifts the protection and changes
  // nothing else, on a state that holds anything at all.
  const liftFirst =
    opts.dryRun !== true && dnsProvider(spec).protectsHostRecords(spec);
  // That apply builds the program from the spec as it is now, so a place, size or disk over the
  // budget would be applied before the removal: refused before any state is opened (host/cost.ts).
  // The removal alone builds nothing, so a host with no such apply is removed whatever its budget.
  if (liftFirst) assertWithinBudget(spec, "host down");
  await assertNoReplicasUp(spec, deps);
  if (opts.dryRun !== true) assertStateOutlivesRun(spec, deps.env);
  run.fire("remove_images");
  // A person's own server outlives its host, so what `host up` started on it is stopped here, while
  // the key that reaches it is still in the state.
  const runtime = declared
    ? await removeImages(spec, deps, opts)
    : isOwnServer(spec)
      ? await stopOwnServer(spec, deps, opts)
      : [];
  run.fire("lift");
  if (liftFirst) {
    const first = await openHostStack(spec, deps, { teardown: true });
    if (first.exported.resources.length) {
      deps.log(
        `host down ${spec.id}: step 1/2 — lift the protection on the host's own records`,
      );
      await first.stack.up();
    }
  }
  const opened = await openHostStack(spec, deps);
  // The machine a program handed over is the program's to remove, after the stack: the host's own records
  // and resources are gone first, so nothing still points at it. Only this host's machines are listed.
  const machines = machineProvider(spec).handedOver
    ? await execList(execContextOf(spec, deps, opened.secrets))
    : [];
  if (opts.dryRun === true) {
    run.fire("preview");
    return [
      ...runtime,
      ...(await opened.stack.destroy({ previewOnly: true })).steps,
      ...machines.map(machineStep),
    ];
  }
  // A removal that stopped half way is safe to run again (it works from the state): the tunnel
  // is refused while the server it served still counts a connection, and that clears in a
  // minute, so the second apply of the same run finishes what the first began.
  const { attempts, delayMs } = deps.destroyRetry ?? {
    attempts: 3,
    delayMs: 45_000,
  };
  for (let attempt = 1; ; attempt++) {
    try {
      run.fire("destroy");
      const removed = await opened.stack.destroy({ previewOnly: false });
      // The names of the web app and the tools server are tagged records, not resources of the stack.
      await removeHostNames({
        spec,
        secrets: opened.secrets,
        fetch: deps.fetch,
        log: deps.log,
      });
      run.fire("release");
      await releaseMachines(spec, deps, opened.secrets, machines);
      // The timer of an ephemeral host ends with the host.
      run.fire("disarm");
      if (hasExpiry(spec)) await disarmExpiry(spec, deps);
      // The gateway's tailnet device is a container of the converge, not a resource of the stack.
      run.fire("drop_device");
      if (declared && spec.ingress.provider === "tailnet")
        await removeTailnetDevice(spec, deps);
      run.fire("finish");
      return [...runtime, ...removed.steps, ...machines.map(machineStep)];
    } catch (e) {
      const effects = run.fire("fail", { attempt, attempts });
      if (effects.includes("rethrow")) throw e;
      deps.log(
        `host down ${spec.id}: the removal stopped (attempt ${attempt} of ${attempts}); trying again in ${Math.round(delayMs / 1000)}s: ${(e as Error).message.split("\n")[0]}`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/** A machine a program holds, as a step of `host down`: `delete machine <its id>`. */
function machineStep(identity: ExecIdentity): Step {
  return [
    "delete",
    "exec:index/machine:Machine",
    `exec:${identity.hostId}::${identity.cloudId}`,
  ];
}

/**
 * Give back every machine of this host the program holds, each by its full identity as the program listed
 * it, and then ask again: an inventory that still shows one is a removal that did not happen, and the verb
 * says so rather than reporting the host gone. A run that stopped half way is safe to run again.
 */
async function releaseMachines(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Readonly<Record<string, string>>,
  machines: readonly ExecIdentity[],
): Promise<void> {
  if (!machineProvider(spec).handedOver) return;
  const ctx = execContextOf(spec, deps, secrets);
  // Asked again first: a retry of a removal that stopped half way must not release what is already gone.
  const held = await execList(ctx);
  for (const identity of machines) {
    if (!held.some((h) => sameIdentity(h, identity))) continue;
    await execRelease(ctx, identity);
    deps.log(
      `host down ${spec.id}: released machine ${identity.cloudId} (${identity.name})`,
    );
  }
  const left = await execList(ctx);
  if (left.length)
    throw new ActionNeededError(
      `host down ${spec.id}: the program behind machine.exec still lists ${left.length} machine(s) of this host after the release: ${left.map((m) => m.cloudId).join(", ")} — the host is not down; run \`host down\` again, or release them in the program's own system`,
    );
}

/**
 * `orchestrator resources destroy --host H --name N` — the ONLY path that
 * deletes a shared backend. Three applies, each reviewable:
 * (1) protect off, (2) empty the bucket on the runner, (3) the resource
 * left out of the program so `up` deletes it.
 */
export async function resourcesDestroy(
  spec: HostSpec,
  name: string,
  deps: HostEngineDeps,
): Promise<void> {
  // Both applies build the program from the spec as it is now (its place, size and disk), so a
  // machine over its budget is refused before anything is read (host/cost.ts).
  assertWithinBudget(spec, "resources destroy");
  const bucket = spec.resources.r2.find((b) => b.name === name);
  const db = spec.resources.upstash.find((d) => d.name === name);
  if (!bucket && !db)
    throw new Error(
      `host ${spec.id} provides no resource named \`${name}\` (resources.r2[].name / resources.upstash[].name)`,
    );
  assertStateOutlivesRun(spec, deps.env);
  if (db && isExistingUpstash(db))
    throw new Error(
      `resources destroy refuses: \`${name}\` is an EXISTING database (resources.upstash[].existing on host ${spec.id}) — not ours to destroy. The host stack holds no resource for it; remove the entry from hosts/${spec.id}.yml and the containers simply stop receiving its exports.`,
    );

  // The order is the machine's (`resource-destroy.machine.ts`): nothing is emptied before the delete has been read and gated.
  const kind = bucket ? "bucket" : "database";
  const run = phase(resourceDestroy);
  run.fire("unprotect");
  deps.log(`resources destroy ${name}: step 1/3 — unprotect`);
  const step1 = await openHostStack(spec, deps, { unprotect: [name] });
  await gatedPreview(step1.stack, deps);
  await step1.stack.up();

  // The delete is read (and gated) BEFORE anything is emptied: a diff the gate refuses must not
  // find a bucket that is already empty and a resource that is still declared.
  run.fire("gate");
  const step3 = await openHostStack(spec, deps, { exclude: [name] });
  await gatedPreview(step3.stack, deps);

  if (bucket) {
    run.fire("empty", { kind });
    deps.log(`resources destroy ${name}: step 2/3 — empty the bucket`);
    const creds = await step1.provider.resolve([
      secretName(bucket.credentialsFrom.accessKeyId),
      secretName(bucket.credentialsFrom.secretAccessKey),
    ]);
    await emptyR2Bucket({
      accountId: spec.ingress.accountId!,
      bucket: bucket.name,
      accessKeyId: creds[secretName(bucket.credentialsFrom.accessKeyId)]!,
      secretAccessKey:
        creds[secretName(bucket.credentialsFrom.secretAccessKey)]!,
      fetch: deps.fetch,
      log: deps.log,
    });
  } else {
    run.fire("nothing_to_empty", { kind });
    deps.log(
      `resources destroy ${name}: step 2/3 — nothing to empty for an upstash database`,
    );
  }

  deps.log(`resources destroy ${name}: step 3/3 — delete`);
  run.fire("delete");
  await step3.stack.up();
  deps.log(
    `resources destroy ${name}: done. Remove it from hosts/${spec.id}.yml, or the next \`host up\` re-creates it.`,
  );
}

export async function secretsSet(
  spec: HostSpec,
  name: string,
  value: string,
  deps: HostEngineDeps,
  /** The verb that stores it, for the record of when and by what (`infra/secret-meta.ts`). */
  source = "secrets set",
): Promise<void> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    throw new Error(`secret name \`${name}\` is not an identifier`);
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  if (!provider.set)
    throw new Error(
      `secrets.provider ${provider.kind} has no write path: ${provider.describe()} is edited where it lives`,
    );
  await provider.set(name, value, source);
  deps.log(`secret ${name} set in ${provider.describe()}`);
}

/**
 * `orchestrator secrets remove NAME --host <id>`: one stored secret deleted for good. Refused while the
 * host spec names it (the next `host up` would stop for it), and until the caller typed `remove <NAME>`.
 */
export async function secretsRemove(
  spec: HostSpec,
  name: string,
  confirm: string | undefined,
  deps: HostEngineDeps,
): Promise<void> {
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  if (!provider.remove)
    throw new Error(
      `secrets.provider ${provider.kind} has no write path: ${provider.describe()} is edited where it lives`,
    );
  if (!(await provider.list()).includes(name))
    throw new ActionNeededError(
      `secret ${name} is not in ${provider.describe()}; \`hq secrets list --host ${spec.id}\` prints the names`,
    );
  const reader = requiredSecrets(spec).find((s) => s.name === name);
  if (reader)
    throw new ActionNeededError(
      `secret ${name} is still named by the host spec (${reader.why}); take it out of .hq/hosts/${spec.id}.yml first`,
    );
  if (confirm?.trim() !== `remove ${name}`)
    throw new ActionNeededError(
      `nothing removed: ${name} would be deleted from ${provider.describe()} for good. A repository's dev-container file may still name it under env.secrets, and its pods then stop at the next provision. To delete it, add --confirm "remove ${name}"`,
    );
  await provider.remove(name);
  if ((await provider.list()).includes(name))
    throw new Error(`secret ${name} is still in ${provider.describe()}`);
  deps.log(`secret ${name} removed from ${provider.describe()}`);
}

/**
 * `orchestrator secrets list --host <id>`: the NAMES the host's secrets provider
 * holds, sorted — never a value. What an operator reads to see which
 * developers' per-developer secrets (`NAME__LOGIN`) are seeded.
 */
export async function secretsList(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<string[]> {
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  return provider.list();
}

/**
 * `secrets list --stale|--json`: the record of each stored value (infra/secret-meta.ts), by name. `undefined`
 * where the provider keeps none (every name then reads as unknown age). Never a value.
 */
export async function secretsMeta(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<Record<string, SecretMeta> | undefined> {
  const state = await openState(spec, deps);
  const provider = secretsProvider(spec, deps, state);
  return provider.meta ? provider.meta() : undefined;
}

/** What a rotation did: never the value, only where it went and what follows. */
export interface RotateResult {
  /** The gateway env name the secret feeds (`GATEWAY_BROKER_SECRET`). */
  env: string;
  /** The name the secrets provider stores it under. */
  name: string;
  /** What the rotation invalidates until the operator acts (from the table). */
  impact: string;
  /** The converge that publishes the new value. */
  converge: string;
  /**
   * What the rotation did to the previous key (broker secret only): `kept` (`--overlap`: the old value is now
   * the previous key), `cleared` (`--finish`, or a plain rotation that ended an open overlap), `none` (no
   * overlap was open, so there was nothing to clear). Absent for any other secret.
   */
  previous?: "kept" | "cleared" | "none";
}

/**
 * `orchestrator secrets rotate <NAME> --host <id>`: mint a fresh value for a
 * gateway secret the factory may mint (a random 32-byte hex string), write it
 * through the provider's `set` (the value travels on the provider's stdin,
 * never argv) and say which converge publishes it. The value is never printed
 * or logged.
 *
 * `<NAME>` is the gateway env name (`GATEWAY_BROKER_SECRET`) or the name
 * the host's secrets provider stores it under. A secret the factory cannot
 * mint — a value issued elsewhere (the GitHub App key) — is refused with the
 * place it is rotated. `GATEWAY_BROKER_SECRET` invalidates every pod's
 * capability, so it needs `yes`, unless it is rotated WITH an overlap:
 *
 *   `overlap`  the old value is stored as the previous key FIRST (`GATEWAY_BROKER_SECRET_PREVIOUS`), then the
 *              new secret: gateway verifies under both until `finish`, so nothing is cut off
 *   `finish`   clears the previous key; the secret is untouched
 *
 * A plain rotation clears an open overlap's previous key before it writes the new secret
 * (host/broker-rotation.machine.ts decides every pair). The store cannot delete a value through the
 * provider seam and takes no empty one, so a cleared previous key is set equal to the secret, which every
 * reader treats as absent.
 */
export async function secretsRotate(
  spec: HostSpec,
  name: string,
  opts: {
    yes?: boolean;
    source?: string;
    overlap?: boolean;
    finish?: boolean;
  },
  deps: HostEngineDeps,
): Promise<RotateResult> {
  if (opts.overlap && opts.finish)
    throw new Error(
      "secrets rotate: --overlap and --finish are separate steps, give one",
    );
  if (!spec.gateway)
    throw new Error(
      `host ${spec.id}: no gateway block, so there is no gateway secret to rotate`,
    );
  const block = spec.gateway;
  // Every stack-config ref, so an id that is not a credential still gets
  // the place it is changed at rather than "not a secret".
  const rows = gatewayRefEntries().filter(
    (r) =>
      (r.when !== "clustered" || block.cluster !== undefined) &&
      (r.when !== "identified" || block.identity !== undefined) &&
      (r.when !== "tools" || block.tools !== undefined),
  );
  const refOf = (r: (typeof rows)[number]): string | undefined => {
    const v = gatewayFieldValue(block, r.field!);
    return typeof v === "string" ? secretName(v) : undefined;
  };
  const row = rows.find((r) => r.env === name || refOf(r) === name);
  if (!row) {
    throw new Error(
      `secrets rotate: \`${name}\` is not a gateway secret of host ${spec.id} (rotatable: ${rows
        .filter((r) => r.mint)
        .map((r) => r.env)
        .join(", ")})`,
    );
  }
  if (row.engineWritten) {
    throw new Error(
      `secrets rotate: ${row.env} is written by \`secrets rotate GATEWAY_BROKER_SECRET --host ${spec.id} --overlap\` and removed by \`--finish\`; it is not rotated by name`,
    );
  }
  if (!row.mint) {
    throw new Error(
      `secrets rotate: ${row.env} is issued elsewhere, so the factory cannot mint it. Rotate it at ${row.rotateAt ?? "its issuer"}`,
    );
  }
  const provided = refOf(row);
  if (!provided) {
    throw new Error(
      `secrets rotate: host ${spec.id}'s gateway block does not declare ${row.field} (${row.env} is unset there); declare it first`,
    );
  }
  const source = opts.source ?? "secrets rotate";
  const converge = `hq host converge --host ${spec.id} --fleet <${FLEET_FILE}>`;
  if (row.env !== BROKER_SECRET_ENV) {
    if (opts.overlap || opts.finish)
      throw new Error(
        `secrets rotate: --overlap and --finish are for ${BROKER_SECRET_ENV} only (the one secret gateway verifies under two keys); ${row.env} has no previous key`,
      );
    if (row.rotateImpact && !opts.yes) {
      throw new Error(
        `secrets rotate: rotating ${row.env} ${row.rotateImpact}. Re-run with --yes to do it`,
      );
    }
    const value = mintValue(row.mint);
    sharedMasker.add([value]);
    await secretsSet(spec, provided, value, deps, source);
    return {
      env: row.env,
      name: provided,
      impact: row.rotateImpact ?? "",
      converge,
    };
  }

  // The broker secret: its state is what the store holds (a previous key that differs from the secret).
  const event: BrokerRotationEvent = opts.overlap
    ? "overlap"
    : opts.finish
      ? "finish"
      : "plain";
  // Asked before the store is read: a refusal touches nothing.
  if (event === "plain" && row.rotateImpact && !opts.yes) {
    throw new Error(
      `secrets rotate: rotating ${row.env} ${row.rotateImpact}. Re-run with --yes to do it, or with --overlap to keep what is signed under the old value working until --finish`,
    );
  }
  const previousName = secretName(
    gatewayFieldValue(block, "brokerSecretPreviousFrom") as string,
  );
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const held = await readStoredValues(provider, [provided, previousName]);
  const state = brokerRotationStateOf(held[previousName], held[provided]);
  const refusal = brokerRotationRefusal(state, event);
  if (refusal)
    throw new Error(
      `secrets rotate: ${row.env} on host ${spec.id}: ${refusal}`,
    );
  if (event === "overlap" && held[provided] === undefined)
    throw new Error(
      `secrets rotate: ${row.env} is not stored on host ${spec.id} yet, so there is no old value to keep: mint it without --overlap`,
    );
  sharedMasker.add(Object.values(held));
  const effects = brokerRotationEffects(state, event);
  let previous: RotateResult["previous"] = effects.includes("clear-previous")
    ? "cleared"
    : "none";
  // Intent first: the old value is stored as the previous key before the secret is replaced. A previous key
  // is ended by setting it EQUAL to the secret (no store takes an empty value: AWS refuses one), which every
  // reader takes as no overlap; that is written after the secret, or the old previous key would stay.
  if (effects.includes("write-previous"))
    await secretsSet(spec, previousName, held[provided]!, deps, source);
  let current = held[provided]!;
  if (event !== "finish") {
    current = mintValue(row.mint);
    sharedMasker.add([current]);
    await secretsSet(spec, provided, current, deps, source);
  }
  if (effects.includes("clear-previous"))
    await secretsSet(spec, previousName, current, deps, source);
  if (effects.includes("write-previous")) previous = "kept";
  return {
    env: row.env,
    name: provided,
    impact: event === "overlap" ? "" : (row.rotateImpact ?? ""),
    converge,
    previous,
  };
}

/** The gateway env name of the one secret that has a previous key. */
const BROKER_SECRET_ENV = "GATEWAY_BROKER_SECRET";

/** The stored values of these names that the provider holds and that are not empty (a missing name is absent from the answer). */
async function readStoredValues(
  provider: SecretsProvider,
  names: readonly string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const n of names) {
    try {
      Object.assign(out, await provider.resolve([n]));
    } catch (e) {
      if (!(e instanceof MissingSecretsError)) throw e;
    }
  }
  return out;
}

/**
 * A fresh value of the kind a row mints: `hex32`, 32 random bytes as hex; `ed25519`, a private key as
 * a PKCS#8 PEM (the gateway's identity among its peers: its public half is what they pin). Never logged.
 */
function mintValue(kind: "hex32" | "ed25519"): string {
  if (kind === "hex32") return randomBytes(32).toString("hex");
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

/**
 * Mint every gateway secret the engine generates (the broker key) that the
 * store does not hold yet; one the store holds is left alone, so running this
 * again never rotates a live key. Returns the stored names it wrote.
 */
export async function mintMissingGatewaySecrets(
  spec: HostSpec,
  deps: HostEngineDeps,
  /** Only these rows, and the verb that asks. */
  opts: { only?: readonly string[]; source?: string } = {},
): Promise<string[]> {
  const block = spec.gateway;
  if (!block || block.remote) return [];
  const held = new Set(await secretsList(spec, deps));
  const minted: string[] = [];
  for (const row of gatewayRefEntriesFor(block)) {
    if (!row.mint || (opts.only && !opts.only.includes(row.env))) continue;
    // Every node of a cluster signs as one gateway with ONE key: a node that minted its own would be
    // a second identity the peers never pinned. The shared value is stored on each host, not minted.
    if (row.env === "GATEWAY_IDENTITY_KEY" && block.cluster !== undefined)
      continue;
    const v = gatewayFieldValue(block, row.field!);
    if (typeof v !== "string") continue;
    const name = secretName(v);
    if (held.has(name)) continue;
    await secretsRotate(
      spec,
      row.env,
      { yes: true, source: opts.source ?? "secrets import --mint" },
      deps,
    );
    minted.push(name);
  }
  return minted;
}

/**
 * The two secrets a tools server needs (`gateway.tools`) are the engine's own to make: nobody outside the
 * host has a use for them, so `host up` and `host converge` mint the ones the store does not hold and
 * nobody runs a command for it. A name the store holds is never touched.
 */
export async function mintToolsSecrets(
  spec: HostSpec,
  deps: HostEngineDeps,
  verb: string,
): Promise<void> {
  if (!spec.gateway?.tools) return;
  await mintMissingGatewaySecrets(spec, deps, {
    only: ["GATEWAY_TOOLS_SECRET", "GATEWAY_CONNECT_KEY"],
    source: verb,
  });
}

function assertOutputKeys(outputs: Record<string, unknown>): void {
  // The same check the reusable workflow re-runs over the CLI's view of the
  // stack after every verb (scripts/no-secret-outputs.ts) — one allow-list,
  // two readers.
  const refusal = describeVerdict(checkStackOutputs(outputs));
  if (refusal)
    throw new Error(
      `stack outputs refused: ${refusal} — no-secret-outputs.test.ts pins the allow-list`,
    );
}

// ── Default (real) dependencies ──────────────────────────────────────────────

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
    kube: (target) => kubeTransport(target),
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
