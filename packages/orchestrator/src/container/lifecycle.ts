import { ingressProvider } from "../providers/ingress/index.js";
import { assertPodVerb, podStateOf } from "./pod-lifecycle.js";
import { podDeviceEffects, podDeviceStateOf } from "./pod-device-lifecycle.js";
import { podDnsEffects, podDnsStateOf } from "./pod-dns-lifecycle.js";
import {
  podMemberStartEffects,
  podMemberStartStateOf,
  podStartAbandoned,
  type PodStartingIntent,
} from "./pod-member-start-lifecycle.js";
import {
  newRestoreTrack,
  restoreAdvance,
  type RestoreTrack,
} from "./checkpoint-restore-lifecycle.js";
import {
  POD_GUARD_ATTEMPTS,
  podRecordReadNext,
  podRecordReadStart,
} from "./pod-record-read-lifecycle.js";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  resolvedManifestText,
  type ResolvedManifest,
} from "../schema/resolved.js";
import {
  isExistingUpstash,
  registrationWaits,
  type HostSpec,
} from "../schema/host.js";
import { requiredSecrets } from "../schema/preflight.js";
import { MissingSecretsError } from "../providers/secrets/types.js";
import {
  BROKER_ACCESS_ID_SECRET,
  BROKER_ACCESS_SECRET_SECRET,
  brokerFor,
  githubSubject,
  type BrokerPerson,
} from "./broker.js";
import { podGitToken } from "./git-token.js";
import { secretName } from "../schema/refs.js";
import { POD_NET_SERVICE } from "../pod/names.js";
import {
  planContainer,
  planPod,
  type ContainerPlan,
  type PodMemberPlan,
  type PodPlan,
  type PodWorkspacePlan,
} from "../plan.js";
import type { FleetRead } from "../fleet/read.js";
import { shellQuote } from "../host/converge.js";
import { hostNetImage } from "../replica.js";
import { isMachineImage, registryHost } from "../schema/safe.js";
import {
  allowRefusal,
  allowViolations,
  type FleetAllow,
} from "../schema/allow.js";
import type { SshRunner, SshTarget } from "../transport/ssh.js";
import { JOIN_NETWORK } from "../runtime/compose/engine.js";
import { resolveSignedImages } from "../host/signed-images.js";
import {
  openHostStack,
  resolveSshTarget,
  targetFromOutputs,
} from "../host/engine.js";
import { normaliseRepoUrl, type SshLedger } from "../schema/fleet.js";
import type { ContainerDeps } from "./deps.js";
import { orgTokenSource, type OrgTokenSource } from "./org-token.js";
import {
  actorIdentity,
  authorizeAccess,
  authorizeActor,
  authorizeOffboarder,
  authorizeOffboarderFor,
  GITHUB_API,
  type ActorIdentity,
  type AuthorisedVia,
  type GithubAccess,
} from "./identity.js";
import {
  renderComposeEnvFile,
  renderEnvFile,
  renderManagementEnvFile,
  renderNetEnvFile,
  envFileNames,
  renderRedisEnvFile,
  renderS3EnvFile,
  reservedEnv,
  resolveEnv,
  runComputed,
  S3_ROOT_SECRET_KEY_ENV,
  type EnvEntry,
} from "./env.js";
import { resolveResourceExports } from "./resources.js";
import {
  EGRESS_MANAGEMENT_KEY_ENV,
  EGRESS_MANAGEMENT_PORT,
  EGRESS_SERVICE,
  egressIsolatedIp,
  egressManagementUrl,
  egressNetworkName,
  egressStoreName,
  generateCaScript,
  memberEgressTokens,
  EGRESS_SLOTS,
  podEgress,
  podEgressConnect,
  podWantsEgress,
  podPerDeveloperSecrets,
  renderConnectMap,
  renderProxyConfig,
  type EgressConnectServer,
  type EgressPlan,
} from "./egress.js";
import { diskFreeProbe } from "./disk.js";
import type { ContainerEngineId } from "../schema/host.js";
import { admitNewPod } from "./admission.js";
import {
  buildContainerModel,
  buildPodModel,
  POD_NET_IMAGE,
  podFixedMemoryMib,
  wantsRedisRest,
} from "../pod/build.js";
import { portAuth } from "../pod/routes.js";
import { containerName, renderCompose } from "../runtime/compose/render.js";
import {
  ARCH_PROBE,
  memberCacheVolumes,
  parseArch,
  repoFileAt,
  type CacheVolume,
} from "./cache.js";
import { declaresComposeRuntime } from "../runtime/compose/host-spec.js";
import { applyPod, removePod } from "../runtime/compose/stage.js";
import type { Step } from "../host/dns-gate.js";
import { ActionNeededError } from "../action-needed.js";
import {
  frontNetwork,
  podGatewayFrontPorts,
  TRAEFIK_CONTAINER,
} from "./front-network.js";
import { usernsHelper, usernsOwnCall } from "./userns.js";
import {
  containerRoutesGated,
  podPublicHostnames,
  renderMemberRoutes,
  renderRoutes,
  ungatedPorts,
  ungatedPortsMessage,
} from "./routes.js";
import {
  machineEgressScript,
  provisionMachineEgress,
  type ProvisionMachineEgress,
} from "./machine-egress.js";
import { dq, heredoc } from "./script-text.js";
import { releaseLine, wakeLine } from "./sleep.js";
import {
  concurrencyKey,
  containerPaths,
  podPaths,
  type ContainerPaths,
  type PodMemberPaths,
  type PodPaths,
} from "./layout.js";
import {
  mintedReadLines,
  mintedValues,
  parseMinted,
  unquoteEnv,
} from "./minted.js";
import {
  departedHostnames,
  publishContainerDns,
  removeContainerDns,
} from "./dns.js";
import {
  deviceClaimsScript,
  listContainerDevices,
  mintContainerAuthKey,
  NO_DEVICE_CLAIMS,
  parseDeviceClaims,
  removeContainerDevices,
  selectContainerDevices,
  tailscaleClient,
  type DeviceClaims,
  type RemoveDevicesResult,
  type TailscaleClient,
} from "./tailscale.js";
import {
  chooseRuntime,
  containerDiagnosticsScript,
  parseTailscaleProbe,
  RUNTIME_PROBE,
  selectedMember,
  tailscaleProbeScript,
  VerifyError,
  verifyContainer,
  verifyPod,
  verifyPublicRoute,
  checkAppSignIn,
  verifySelect,
  type PodVerifyResult,
  type SelectVerifyResult,
  type VerifyResult,
} from "./verify.js";
import {
  renderOnboarding,
  renderPodOnboarding,
  renderPodSyncSummary,
  renderPodTeardownSummary,
  renderSelection,
  renderSyncSummary,
  renderTeardownSummary,
} from "./summary.js";
import { reachFor } from "./shell.js";
import {
  discardRestore,
  restoreCheckpoint,
  runningCheckpointImages,
  type CheckpointRestore,
  type Registry,
} from "./checkpoint.js";

/**
 * The four container verbs: `provision`, `sync`, `teardown`, `purge`.
 * Every external edge is a `ContainerDeps` seam, so the whole flow runs under
 * test with fakes; the parts that need a real host are listed in the
 * task report, not hidden behind a mock.
 *
 * What is shared by all four (`openContainer`): the actor, the plan, the
 * host stack (for `serverIp`/`tunnelId` — the only two outputs a container
 * needs), every secret the manifest and the host name, and the SSH target.
 * What is deliberately NOT here: a stack apply. A container is host files +
 * `docker compose up`, and N developers provisioning in parallel must not
 * serialise on the host stack.
 *
 * Concurrency: the caller workflow keys on `concurrencyKey()`
 * (`container:{host}:{user}:{repo}`); the host side holds an flock on the
 * project for the duration of each remote script, so two runners that raced
 * the workflow-level mutex still cannot interleave `up` and `down`.
 */
export interface ContainerInput {
  manifest: ResolvedManifest;
  /** Absolute path of the manifest — `env.computed` scripts run relative to its directory. */
  manifestPath: string;
  spec: HostSpec;
  zone: string;
  user: string;
  /** Offboarding: the dispatcher removing `user`'s container (teardown/purge only; must be an org admin). */
  by?: string | undefined;
  /** Set when the manifest came from a FLEET entry: what was read, at which sha. */
  fleet?: FleetOrigin | undefined;
}

/** Where a fleet-provisioned container's manifest came from — recorded beside it on the host. */
export interface FleetOrigin {
  /** The fleet file (absolute, on the runner). */
  path: string;
  /** `owner/name`. */
  slug: string;
  url: string;
  /** As written in the fleet. */
  ref: string;
  /** What `ref` resolved to. */
  sha: string;
  devcontainerPath: string;
  /** What the fleet file grants this entry (`allow`); absent = nothing. Judged again by every verb that acts on the entry. */
  allow?: FleetAllow | undefined;
}

/**
 * A fleet MEMBER's manifest is the repository's, not the host owner's: every
 * request in it that reaches past the container (computed scripts on the
 * runner, stored secrets, a pull token, egress secrets, host resources) must
 * be inside what its fleet entry grants. The read already judged it; every
 * verb that acts on the entry judges it again here, so a manifest that
 * reached a verb by any other road is held to the same grant. A lone
 * container (no fleet) is its operator's own and is not judged.
 */

/**
 * The networks Traefik is on, captured into `traefik_nets` (not piped into
 * `grep -q`: under pipefail an early-exiting grep can SIGPIPE the producer and
 * read "joined" as "not joined").
 */
const TRAEFIK_NETS = `traefik_nets="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' ${TRAEFIK_CONTAINER} 2>/dev/null || true)"`;

/**
 * Traefik joins the project's own network (front-network.ts): it is that
 * network's one endpoint besides the container, so it is the only thing on the
 * host that reaches the container's ports. Idempotent, and a failure ends the
 * run in every mode: a project whose names would not answer is not provisioned.
 */
export function traefikJoinScript(
  project: string,
  /** More networks of the project Traefik joins: a pod's egress network while an isolated member answers there. */
  extra: readonly string[] = [],
): string {
  const q = shellQuote;
  const nets = [frontNetwork(project), ...extra];
  return `# Traefik is the one other endpoint of the project's own network${extra.length ? "s" : ""}.
${TRAEFIK_NETS}
${nets
  .map(
    (net) => `case " $traefik_nets " in
  *" "${q(net)}" "*) ;;
  *)
    ${JOIN_NETWORK} ${q(net)} ${TRAEFIK_CONTAINER} \
      || { echo ${q(`::error::Traefik could not join ${net}: the names of ${project} would not answer`)} >&2; exit 1; }
    echo ${q(`traefik joined ${net}`)}
    ;;
esac
`,
  )
  .join("")}`;
}

/** Before a project's network is removed: Traefik leaves it (a network with an endpoint left cannot be removed). */
export function traefikLeaveScript(
  project: string,
  extra: readonly string[] = [],
): string {
  const q = shellQuote;
  const nets = [frontNetwork(project), ...extra];
  return `${TRAEFIK_NETS}
${nets
  .map(
    (net) => `case " $traefik_nets " in
  *" "${q(net)}" "*) docker network disconnect -f ${q(net)} ${TRAEFIK_CONTAINER} ;;
esac
`,
  )
  .join("")}`;
}

export function assertMemberAllowed(
  manifest: ResolvedManifest,
  fleet: FleetOrigin | undefined,
): void {
  if (!fleet) return;
  const problems = allowViolations(manifest, fleet.allow, fleet.slug, {
    declared: false,
  });
  if (problems.length) throw allowRefusal(fleet.slug, problems);
}

/**
 * The developer's POD as the verbs receive it from
 * `input.ts`: the fleet read it came from (re-planned once membership is
 * decided, `openPod`), the plan, every CANDIDATE member with its resolved
 * manifest, origin and on-host paths, and the flags only a provision reads.
 * `entry` is the slug `--entry` named — the member to select at provision,
 * the one member to sync, the member a `select` makes public.
 */
export interface PodInput {
  kind: "pod";
  read: FleetRead;
  pod: PodPlan;
  members: PodMemberInput[];
  workspaces: PodWorkspacePlan[];
  spec: HostSpec;
  zone: string;
  user: string;
  /** Offboarding: the dispatcher removing `user`'s pod (teardown/purge only; must be an org admin). */
  by?: string | undefined;
  /** The fleet file (absolute, on the runner). */
  fleetPath: string;
  entry?: string | undefined;
}

export interface PodMemberInput {
  plan: PodMemberPlan;
  manifest: ResolvedManifest;
  fleet: FleetOrigin;
  paths: PodMemberPaths;
}

export type VerbInput = ContainerInput | PodInput;

export function isPodInput(input: VerbInput): input is PodInput {
  return "kind" in input && input.kind === "pod";
}

/** `--by` is teardown/purge only: nobody provisions or syncs on another's behalf. */
function assertNotOffboarding(input: VerbInput, verb: string): void {
  if (input.by && input.by !== input.user)
    throw new Error(
      `container ${verb} --by ${input.by}: only teardown and purge accept --by (offboarding); ${input.user} provisions their own container`,
    );
}

interface ContainerContext {
  input: ContainerInput;
  identity: ActorIdentity;
  plan: ContainerPlan;
  paths: ContainerPaths;
  secrets: Record<string, string>;
  target: SshTarget;
  tunnelId: string | undefined;
  serverIp: string | undefined;
  tailscale: TailscaleClient | undefined;
  key: string;
}

/** One shell word: left bare when it is plainly safe, single-quoted otherwise (a second fence behind the schema). */
function word(value: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(value) ? value : shellQuote(value);
}

/**
 * `hooks.env` names handed on to `factory-sync` as `NAME="$NAME"`. A name is an
 * UPPER_SNAKE variable name or the script is not written at all: a name is
 * expanded INSIDE double quotes, where a quote could not protect it.
 */
function passthroughWords(names: readonly string[]): string {
  return names
    .map((n) => {
      if (!/^[A-Z][A-Z0-9_]*$/.test(n))
        throw new Error(
          `hooks.env name ${JSON.stringify(n.slice(0, 60))} is not an environment variable name`,
        );
      return `${n}="$${n}"`;
    })
    .join(" ");
}

export function lockPreamble(
  paths: Pick<ContainerPaths, "dir" | "routes" | "lock">,
  verb: string,
): string {
  return `set -euo pipefail
mkdir -p ${shellQuote(paths.dir)} ${shellQuote(path.posix.dirname(paths.routes))}
exec 9>${shellQuote(paths.lock)}
if ! flock -w 600 9; then
  echo "::error::another orchestrator container verb holds the lock for this project (${dq(verb)} waited 600s)" >&2
  exit 1
fi
`;
}

function composeCmd(paths: ContainerPaths, project: string): string {
  // `--env-file` only when the reserved file exists: teardown after a
  // partial provision (or over a legacy project) must still find the stack.
  return `docker compose -p ${shellQuote(project)} -f ${shellQuote(paths.compose)} $([ -f ${shellQuote(paths.composeEnv)} ] && printf -- '--env-file %s' ${shellQuote(paths.composeEnv)})`;
}

// ── shared opening ───────────────────────────────────────────────────────────

/**
 * Every secret NAME one container needs beyond the host's own: what the
 * manifest requires (`preflight.ts`), the R2 pair of each bucket it names,
 * and an `existing` database's REST pair — read ONLY here (no host verb
 * needs it — the stack declares nothing for it).
 */
function containerSecretNames(
  spec: HostSpec,
  manifest: ResolvedManifest,
): Set<string> {
  const extra = new Set<string>();
  for (const s of requiredSecrets(spec, manifest))
    if (!s.optional) extra.add(s.name);
  for (const r of manifest.resources.r2) {
    const b = spec.resources.r2.find((x) => x.name === r.name);
    if (b) {
      extra.add(secretName(b.credentialsFrom.accessKeyId));
      extra.add(secretName(b.credentialsFrom.secretAccessKey));
    }
  }
  for (const r of manifest.resources.upstash) {
    const d = spec.resources.upstash.find((x) => x.name === r.name);
    if (d && isExistingUpstash(d)) {
      if (d.existing.restUrlFrom.startsWith("secret:"))
        extra.add(secretName(d.existing.restUrlFrom));
      extra.add(secretName(d.existing.restTokenFrom));
    }
  }
  return extra;
}

export async function resolveContainerSecrets(
  opened: Awaited<ReturnType<typeof openHostStack>>,
  names: Set<string>,
  /** Resolved when the provider holds them, skipped (never an error) when it does not. */
  optional: readonly string[] = [],
): Promise<Record<string, string>> {
  const missing = [...names].filter((n) => !(n in opened.secrets));
  const wanted = optional.filter(
    (n) => !(n in opened.secrets) && !names.has(n),
  );
  if (!missing.length && !wanted.length) return { ...opened.secrets };
  try {
    return {
      ...opened.secrets,
      ...(await opened.provider.resolve([...missing, ...wanted])),
    };
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
    const missingRequired = e.missing.filter((n) => missing.includes(n));
    if (missingRequired.length) throw e;
    const present = wanted.filter((n) => !e.missing.includes(n));
    return {
      ...opened.secrets,
      ...(missing.length || present.length
        ? await opened.provider.resolve([...missing, ...present])
        : {}),
    };
  }
}

/**
 * The optional per-host names a container may additionally read: the
 * Cloudflare Access service token in front of gateway's broker, asked for
 * only where gateway runs.
 */
function optionalContainerSecretNames(spec: HostSpec): readonly string[] {
  return spec.gateway
    ? [BROKER_ACCESS_ID_SECRET, BROKER_ACCESS_SECRET_SECRET]
    : [];
}

async function openContainer(
  input: ContainerInput,
  deps: ContainerDeps,
): Promise<ContainerContext & { via: AuthorisedVia }> {
  const { manifest, spec, user } = input;
  const identity = actorIdentity(manifest, user, deps.env);
  const plan = planContainer(manifest, spec, user, input.zone);
  const paths = containerPaths(spec, plan.project);
  const key = concurrencyKey(spec.id, user, manifest.repo.name);
  deps.log(`container ${plan.project} on host ${spec.id} (${key})`);

  const opened = await openHostStack(spec, deps);
  const secrets = await resolveContainerSecrets(
    opened,
    containerSecretNames(spec, manifest),
    [...optionalContainerSecretNames(spec), ...manifest.env.optionalSecrets],
  );

  // Every verb is authorised the same way: a teardown of someone else's
  // container is as much an act on their environment as a provision. The
  // one exception is OFFBOARDING (`--by`): the target is not checked (they
  // may have just left), the dispatcher must be an org admin.
  let via: AuthorisedVia;
  if (input.by && input.by !== user) {
    await authorizeOffboarder(manifest, input.by, user, {
      fetch: deps.fetch,
      orgToken: orgTokenSource(spec, secrets, deps.fetch),
      log: deps.log,
    });
    via = "org";
  } else {
    via = await authorizeActor(manifest, user, {
      fetch: deps.fetch,
      orgToken: orgTokenSource(spec, secrets, deps.fetch),
      log: deps.log,
    });
  }

  const outputs = await opened.stack.outputs();
  const t = targetFromOutputs(spec, outputs);
  // Over the tailnet when the host spec says so (host/engine.ts
  // `resolveSshTarget`). A container verb runs many ssh calls, so the
  // ephemeral runner node — if this call joined one — is left by the
  // workflow's last step, not here.
  const { target } = await resolveSshTarget(spec, deps, secrets, t);
  return {
    input,
    identity,
    plan,
    paths,
    secrets,
    target,
    tunnelId: t.tunnelId,
    serverIp: t.serverIp,
    tailscale: tailscaleClient(spec, secrets, deps.fetch),
    key,
    via,
  };
}

// ── the container record ─────────────────────────────────────────────────────

/**
 * `container.json` beside the generated files: WHO holds the container and
 * WHICH repo it is, so `fleet sync` can converge every container on a host
 * from the fleet and so a second repo cannot take over a developer's one
 * name (one domain per developer — `dev-{user}` for every
 * repo; the first repo provisioned under it owns it until torn down).
 */
interface ContainerRecord {
  v: 1;
  project: string;
  user: string;
  repo: { url: string; slug: string; name: string };
  /** `fleet`: provisioned from a fleet entry (re-converged by `fleet sync`); `manifest`: a v1/devcontainer file on the runner. */
  source: "fleet" | "manifest";
  fleet?: { ref: string; sha: string; devcontainerPath: string } | undefined;
}

function containerRecord(
  input: ContainerInput,
  plan: ContainerPlan,
): ContainerRecord {
  const id = normaliseRepoUrl(input.manifest.repo.url ?? "");
  return {
    v: 1,
    project: plan.project,
    user: input.user,
    repo: {
      url: input.fleet?.url ?? id?.url ?? input.manifest.repo.url ?? "",
      slug: input.fleet?.slug ?? id?.slug ?? "",
      name: input.manifest.repo.name,
    },
    source: input.fleet ? "fleet" : "manifest",
    ...(input.fleet
      ? {
          fleet: {
            ref: input.fleet.ref,
            sha: input.fleet.sha,
            devcontainerPath: input.fleet.devcontainerPath,
          },
        }
      : {}),
  };
}

// ── provision ────────────────────────────────────────────────────────────────

export interface ProvisionResult {
  plan: ContainerPlan;
  env: { file: EnvEntry[]; reserved: EnvEntry[] };
  runtime: string | undefined;
  verify: VerifyResult;
  summary: string;
  concurrencyKey: string;
}

/**
 * The remote provision script: files, registry login, `compose up`. Exported so a test pins it.
 *
 * On a host whose runtime is declared as stage resources (`runtime/compose/`), the containers, networks and volumes are
 * the pod's stage and the script writes the container's files alone: no compose file, no compose env
 * (its values are the stage's secrets), no `compose up` and no Traefik join (the stage joins it).
 */
export function provisionScript(c: {
  paths: ContainerPaths;
  project: string;
  files: {
    routes: string;
    manifest: string;
    envFile: string;
    record: string;
    /** The git token of a host with no gateway (`git.tokenEnv`); absent: no token file, and a stale one is removed. */
    gitToken?: string | undefined;
  } & (
    | { compose: string; composeEnv: string; declared?: undefined }
    | { declared: true }
  );
  /** The repo URL this provision is for — refused if the project's record names another. */
  repoUrl: string;
  registry?: { host: string; user: string; token: string } | undefined;
  /** The machine's proxy and CA (`provisionMachineEgress`), written beside the container's files. */
  machine?: ProvisionMachineEgress | undefined;
  /** The image it runs, when that is one built on this machine: it must be there before anything is written. */
  builtHere?: string | undefined;
}): string {
  const { paths, files } = c;
  const parts = [
    ...(c.builtHere === undefined
      ? []
      : [
          `if ! docker image inspect ${shellQuote(c.builtHere)} >/dev/null 2>&1; then
  echo ${shellQuote(`::error::${c.builtHere} is not on this machine yet: \`hq devcontainer build\` makes the image of a repository's dev-container file, \`hq host images\` the host's own`)} >&2
  exit 1
fi
`,
        ]),
    lockPreamble(paths, "provision"),
    usernsHelper(paths, { tree: [paths.dir] }),
  ];
  // One domain per developer: the project name is the developer's, and the
  // FIRST repo provisioned under it owns it. Checked under the lock, on the
  // host, against the record — never against a runner-side guess.
  parts.push(`if [ -f ${shellQuote(paths.record)} ]; then
  have=$(jq -r '.repo.url // ""' ${shellQuote(paths.record)} 2>/dev/null || true)
  if [ -n "$have" ] && [ "$have" != ${shellQuote(c.repoUrl)} ]; then
    echo "::error::${dq(c.project)} is already $have's container on this host (one domain per developer); tear it down before provisioning ${dq(c.repoUrl)} under the same name" >&2
    exit 1
  fi
fi
`);
  parts.push(`umask 077\n`);
  parts.push(heredoc(paths.envFile, files.envFile, "0600"));
  if (!files.declared)
    parts.push(heredoc(paths.composeEnv, files.composeEnv, "0600"));
  parts.push(
    files.gitToken !== undefined
      ? heredoc(paths.gitToken, files.gitToken, "0600")
      : `rm -f ${shellQuote(paths.gitToken)}\n`,
  );
  parts.push(`umask 022\n`);
  parts.push(heredoc(paths.manifest, files.manifest, "0644"));
  if (!files.declared)
    parts.push(heredoc(paths.compose, files.compose, "0644"));
  parts.push(heredoc(paths.routes, files.routes, "0644"));
  parts.push(heredoc(paths.record, files.record, "0644"));
  parts.push(machineEgressScript(c.machine));
  if (c.registry) {
    // Token over stdin, never on the command line (readable in `ps`).
    parts.push(
      `printf '%s' ${shellQuote(c.registry.token)} | docker login ${shellQuote(c.registry.host)} -u ${shellQuote(c.registry.user)} --password-stdin >/dev/null\n`,
    );
  }
  parts.push(usernsOwnCall(paths));
  if (files.declared) return parts.join("");
  parts.push(`# --force-recreate: the env file changed (tokens are fresh on every provision);
# over a project the legacy compose created this prints Recreating, not Creating,
# and the named volumes are untouched.
# Pull first, then up: \`compose pull\` honours each service's pull_policy (an image built on this
# machine is \`never\`), which a pull flag on \`up\` would override.
${composeCmd(paths, c.project)} pull --quiet
${composeCmd(paths, c.project)} up -d --force-recreate --remove-orphans
${composeCmd(paths, c.project)} ps
`);
  parts.push(traefikJoinScript(c.project));
  return parts.join("");
}

/** Re-authenticate the entrypoint-managed tailscaled process under `hostname` with a FRESH key. */
export function tailscaleRejoinScript(
  container: string,
  hostname: string,
  authKey: string,
): string {
  const c = shellQuote(container);
  // The key over stdin, never on the command line (`ps`, /proc/*/cmdline on
  // the host) — the same rule as `docker login`; `printf` is a builtin, so no
  // host process carries it, and tailscale's `file:` source reads the pipe.
  return `set -u
docker exec ${c} tailscale logout 2>/dev/null || true
printf '%s' ${shellQuote(authKey)} | docker exec -i ${c} tailscale up --auth-key=file:/dev/stdin --hostname=${shellQuote(hostname)} --accept-routes --accept-dns=false --stateful-filtering=false
sleep 5
`;
}

/**
 * The person a container acts as — GitHub's immutable id for the actor — asked
 * once, and only when a broker needs it. The capability binds it, so a lookup
 * that fails ends the provision.
 */
function brokerPerson(
  login: string,
  deps: Pick<ContainerDeps, "fetch" | "env">,
): BrokerPerson {
  let p: Promise<string> | undefined;
  return {
    login,
    subject: () =>
      (p ??= githubSubject(login, deps.fetch, deps.env.FACTORY_GITHUB_TOKEN)),
  };
}

/**
 * Takes back what the checkpoint restore made, after a failed provision
 * (checkpoint-restore-lifecycle.ts decides whether anything is owed).
 */
async function takeBackRestore(
  track: RestoreTrack,
  deps: Pick<ContainerDeps, "log">,
  id: string,
): Promise<void> {
  const effects = restoreAdvance(track, "provision_failed");
  if (!effects.includes("discard")) return;
  try {
    const removed = await track.discard!();
    restoreAdvance(track, removed ? "discard_removed" : "discard_kept");
    deps.log(
      removed
        ? `checkpoint ${id}: the provision failed, so the image and the volumes the restore made are removed again; run it again`
        : `checkpoint ${id}: the provision failed after the container was created, so its image and volumes stay; run the same command again to go on`,
    );
  } catch (error) {
    restoreAdvance(track, "discard_failed");
    deps.log(
      `checkpoint ${id}: the provision failed and what the restore made could not be removed (${error instanceof Error ? error.message : String(error)}); run the same command again to go on`,
    );
  }
}

/**
 * Containers that joined `owner`'s network, started again when it has another one now: a container that stopped and
 * came back has a new namespace, and what joined the old one listens where nobody is.
 */
export function rejoinScript(owner: string, joined: readonly string[]): string {
  return `ns() { pid=$(docker inspect -f '{{.State.Pid}}' "$1" 2>/dev/null || echo 0); [ "$pid" -gt 0 ] && docker exec "$1" readlink /proc/self/ns/net 2>/dev/null || true; }
now=$(ns ${shellQuote(owner)})
for c in ${joined.map(shellQuote).join(" ")}; do
  [ -z "$now" ] || [ "$(ns "$c")" = "$now" ] || { echo "$c joins the network of ${dq(owner)} again"; docker restart "$c" >/dev/null || true; }
done
`;
}

/** What the pod's stage is given: each reserved value by its name, and the text of the machine's env file by its path. */
export function podStageSecrets(
  reserved: readonly { name: string; value: string }[],
  machine: { env?: string | undefined; paths: { env: string } } | undefined,
): Record<string, string> {
  return {
    ...Object.fromEntries(reserved.map((e) => [e.name, e.value])),
    ...(machine?.env !== undefined
      ? { [`file:${machine.paths.env}`]: machine.env }
      : {}),
  };
}

export async function provision(
  input: ContainerInput,
  deps: ContainerDeps,
  /** A checkpoint to start the container from (`--from-checkpoint`): its image and volumes go in first. */
  opts: { checkpoint?: CheckpointRestore | undefined } = {},
): Promise<ProvisionResult> {
  const track = newRestoreTrack();
  try {
    const result = await provisionContainer(input, deps, opts, track);
    restoreAdvance(track, "provision_ok");
    return result;
  } catch (error) {
    if (opts.checkpoint)
      await takeBackRestore(track, deps, opts.checkpoint.meta.id);
    throw error;
  }
}

async function provisionContainer(
  input: ContainerInput,
  deps: ContainerDeps,
  opts: { checkpoint?: CheckpointRestore | undefined },
  track: RestoreTrack,
): Promise<ProvisionResult> {
  assertNotOffboarding(input, "provision");
  assertMemberAllowed(input.manifest, input.fleet);
  if (input.manifest.egress?.proxy?.enabled)
    throw new Error(
      "egress.proxy is a pod feature (the proxy shares the pod's network namespace and DNS) — a single container has no pod; declare the repository as a member of a pod fleet",
    );
  if (input.manifest.cache?.length)
    throw new Error(
      "`cache` is a pod feature (its volume is shared by the pods on the host that hold the repository) — a single container has no pod; declare the repository as a member of a pod fleet",
    );
  const ctx = await openContainer(input, deps);
  const { manifest, spec } = input;
  const { plan, paths, secrets, target } = ctx;
  // The pod's git credential: the broker's exchange on a host with a gateway (below), the token the
  // platform set on one with none (git-token.ts). Read first, so a missing one changes nothing.
  const gitToken = podGitToken(spec, deps.env);

  // Runner-side resolution: computed scripts, resource exports, the env file.
  // A fleet-provisioned repo has no checkout on the runner: its computed
  // scripts are fetched at the fleet's sha into a scratch directory first.
  const computed = await runComputed(manifest, {
    runLocal: deps.runLocal,
    cwd: input.fleet
      ? await fetchComputedScripts(manifest, input.fleet, deps)
      : path.dirname(input.manifestPath),
    env: deps.env,
    member: input.fleet
      ? { granted: input.fleet.allow?.computedEnv ?? [] }
      : undefined,
  });
  const resources = await resolveResourceExports({
    manifest,
    host: spec,
    secrets,
    fetch: deps.fetch,
  });
  // Per-provision credentials.
  const redisRestToken = wantsRedisRest(manifest)
    ? deps.mintToken()
    : undefined;
  const s3SecretAccessKey = manifest.services.s3 ? deps.mintToken() : undefined;
  // What the container's own services share is kept from the last provision, never made again.
  const minted = mintedValues(
    manifest.env.minted,
    manifest.env.minted.length
      ? parseMinted(
          await deps.ssh.run(
            target,
            `${mintedReadLines([{ service: "", envFile: paths.envFile, names: manifest.env.minted }]).join("\n")}\n`,
          ),
        )[""]
      : undefined,
    deps.mintToken,
  );
  const fileEnv = resolveEnv({
    manifest,
    plan,
    secrets,
    minted,
    computed,
    resources,
    redisRestToken,
    s3SecretAccessKey,
  });
  let tailscaleAuthKey: string | undefined;
  if (ctx.tailscale) {
    tailscaleAuthKey = await mintContainerAuthKey(
      spec,
      ctx.tailscale,
      `orchestrator container ${plan.project} provision`,
    );
  }
  const reserved = reservedEnv({
    identity: ctx.identity,
    plan,
    tailscaleAuthKey,
    broker: await brokerFor(
      spec,
      secrets,
      brokerPerson(ctx.identity.login, deps),
      [ctx.identity.repoUrl],
      deps.fetch,
    ),
    redisRestToken,
    s3SecretAccessKey,
  });

  // The runtime is PROBED before the compose is rendered (never assumed).
  const runtime = chooseRuntime(
    manifest,
    await deps.ssh.run(target, RUNTIME_PROBE),
    deps.log,
    { engine: target.containerEngine },
  );

  // A container started from a checkpoint keeps that image: the one this provision restores, else
  // the one it already runs (a provision of its own, or the sync's, never recreates it from the
  // repository's image).
  const container = containerName(plan.project);
  const checkpointImage =
    opts.checkpoint?.image ??
    (await runningCheckpointImages(deps, target, [container])).get(container);
  if (checkpointImage && !opts.checkpoint)
    deps.log(
      `provision: ${container} runs ${checkpointImage}, the image of a checkpoint; it keeps it (tear the container down to go back to the repository's image)`,
    );

  const resolvedManifest = resolvedManifestFor(manifest, plan);
  // The engine's image this container runs (its `image.base`, run directly) is pulled and its
  // signature checked on the host first; the compose file names it by the digest that was checked.
  const pinnedImages = await signedEngineImages(
    spec,
    secrets,
    ctx.identity.login,
    [manifest],
    { member: input.fleet !== undefined },
    { ssh: deps.ssh, target, log: deps.log },
  );
  const engineImage = engineImageOf(manifest);
  const machine = provisionMachineEgress(spec, deps.env);
  const model = buildContainerModel({
    manifest,
    plan,
    containerDir: paths.dir,
    runtime,
    reservedNames: reserved.map((e) => e.name),
    ...(checkpointImage
      ? { image: checkpointImage }
      : engineImage !== undefined
        ? { image: pinnedImages.get(engineImage)! }
        : {}),
    ...(gitToken !== undefined ? { gitTokenFile: paths.gitToken } : {}),
    machine: machine?.model,
  });
  const own = {
    routes: renderRoutes(manifest, plan, {
      ingress: ingressProvider(spec).routers(spec),
      gated: containerRoutesGated(spec, plan.zone),
    }),
    manifest: resolvedManifestText(resolvedManifest),
    envFile: renderEnvFile(fileEnv),
    record: `${JSON.stringify(containerRecord(input, plan), null, 2)}\n`,
    ...(gitToken !== undefined ? { gitToken } : {}),
  };
  // Where the runtime is declared as stage resources, the containers are the pod's stage (below); elsewhere, compose.
  const declared = declaresComposeRuntime(spec);
  const files = declared
    ? { ...own, declared: true as const }
    : {
        ...own,
        compose: renderCompose(model),
        composeEnv: renderComposeEnvFile(reserved),
      };
  const pullRef = pullTokenRef(
    manifest,
    spec,
    manifest.image.ref ?? manifest.image.base,
    { member: input.fleet !== undefined },
  );
  const registry = pullRef
    ? {
        host: registryHost(manifest.image.ref ?? manifest.image.base),
        user: ctx.identity.login,
        token: secrets[secretName(pullRef)]!,
      }
    : undefined;

  // A checkpoint's image and volumes are on the host before compose creates the container.
  if (opts.checkpoint) {
    const checkpoint = opts.checkpoint;
    const { made } = await restoreCheckpoint(
      spec,
      deps,
      target,
      checkpoint,
      registry,
    );
    restoreAdvance(track, made ? "restore_made" : "restore_reused");
    if (made) track.discard = () => discardRestore(deps, target, checkpoint);
  }
  deps.log(
    `provision: writing ${paths.dir} and ${paths.routes}, then ${declared ? "the pod's stage" : "compose up"}`,
  );
  await deps.ssh.run(
    target,
    provisionScript({
      paths,
      project: plan.project,
      files,
      repoUrl: containerRecord(input, plan).repo.url,
      registry,
      machine,
      builtHere: [manifest.image.ref ?? manifest.image.base].find(
        isMachineImage,
      ),
    }),
    { log: deps.log },
  );
  if (declared)
    await applyPod(spec, deps, {
      model,
      // The files the container reads at start: a change is a new container, as `--force-recreate` was.
      inputs: createHash("sha256").update(JSON.stringify(own)).digest("hex"),
      keepVolumes: manifest.teardown.preserveVolumes,
      secrets: podStageSecrets(reserved, machine),
      traefik: TRAEFIK_CONTAINER,
    });
  const joined = model.containers.filter(
    (c) => c.network.mode === "join" && !c.oneshot,
  );
  if (declared && joined.length)
    await deps.ssh.run(
      target,
      rejoinScript(
        `${plan.project}-app-1`,
        joined.map((c) => `${plan.project}-${c.name}-1`),
      ),
      { log: deps.log },
    );

  // Tailscale: the state volume keeps the node key across recreates, so a
  // still-valid device reconnects as ITSELF (stable URL). Only when it does
  // not come up under the rendered name is re-authenticated through the
  // entrypoint-managed daemon with a fresh key.
  if (ctx.tailscale && plan.tailscaleHostname) {
    await ensureJoined(
      joinContext(ctx),
      deps,
      `${plan.project}-app-1`,
      plan.tailscaleHostname,
    );
  }

  const verify = await verifyContainer({
    spec,
    manifest,
    plan,
    target,
    deps: {
      ssh: deps.ssh,
      fetch: deps.fetch,
      sleep: deps.sleep,
      log: deps.log,
    },
  });

  await publishContainerDns({
    spec,
    plan,
    tunnelId: ctx.tunnelId,
    serverIp: ctx.serverIp,
    secrets,
    fetch: deps.fetch,
    log: deps.log,
    deps,
  });

  // The public half of the gate — after DNS, because the hostname does not
  // resolve before it: the default hostname must answer HTTP 200 through the
  // tunnel, or the provision FAILS (the legacy smoke's rule, verify.ts).
  try {
    await verifyPublicRoute({
      spec,
      manifest,
      plan,
      result: verify,
      deps: { fetch: deps.fetch, sleep: deps.sleep, log: deps.log },
    });
  } catch (error) {
    await logContainerDiagnostics(deps, target, plan.project);
    throw error;
  }

  const summary = renderOnboarding({
    manifest,
    plan,
    verify,
    reach: reachFor(input),
  });
  return {
    plan,
    env: { file: fileEnv, reserved },
    runtime,
    verify,
    summary,
    concurrencyKey: ctx.key,
  };
}

/**
 * Fleet mode: `env.computed[].script` paths are repo-relative and the repo is
 * not checked out on the runner. Fetch each at the entry's sha (the contents
 * API, raw, FACTORY_GITHUB_TOKEN for a private repo) into a scratch tree
 * that mirrors the repo's layout, so a script's relative `source`s work.
 */
async function fetchComputedScripts(
  manifest: ResolvedManifest,
  fleet: FleetOrigin,
  deps: Pick<ContainerDeps, "fetch" | "env" | "log">,
): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-computed-"));
  if (!normaliseRepoUrl(fleet.url))
    throw new Error(`fleet entry ${fleet.slug}: not a GitHub URL`);
  for (const entry of manifest.env.computed) {
    const rel = path.posix.normalize(entry.script);
    if (rel.startsWith("..") || path.posix.isAbsolute(rel))
      throw new Error(
        `env.computed script \`${entry.script}\` must be a path inside the repository`,
      );
    const file = await repoFileAt(fleet.url, fleet.sha, rel, deps);
    if (file.text === undefined)
      throw new Error(
        `env.computed script \`${entry.script}\` at ${fleet.slug}@${fleet.sha.slice(0, 12)}: HTTP ${file.status}${file.status === 404 ? " (private repo? FACTORY_GITHUB_TOKEN)" : ""}`,
      );
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.text, { mode: 0o755 });
    deps.log(`computed: fetched ${rel} at ${fleet.sha.slice(0, 12)}`);
  }
  return dir;
}

/** The manifest as the entrypoint reads it: defaults filled, the two templated strings RENDERED. */
function resolvedManifestFor(
  manifest: ResolvedManifest,
  plan: ContainerPlan,
): ResolvedManifest {
  const m = structuredClone(manifest);
  if (m.access.tailscale && plan.tailscaleHostname)
    m.access.tailscale.hostname = plan.tailscaleHostname;
  if (m.coordination && plan.coordination)
    m.coordination.actorLabel = plan.coordination.actorLabel;
  return m;
}

/**
 * The stored secret a registry login for `imageRef` may use, or none.
 *
 * A container of a FLEET member names its own image, so the registry the login
 * goes to is the member's choice: a token is sent only to the registry its
 * grant names (`allow.pullToken`, filled into `image.pull` by the read) or,
 * for the host spec's own `image.pull`, to the registry that serves the
 * engine's images. A lone container is its operator's own: whatever the
 * operator wrote, as before.
 */
export function pullTokenRef(
  manifest: ResolvedManifest,
  spec: HostSpec,
  imageRef: string,
  opts: { member: boolean },
): string | undefined {
  const own = manifest.image.pull?.tokenFrom;
  if (own) return own;
  const host = spec.image?.pull?.tokenFrom;
  if (!host) return undefined;
  if (!opts.member) return host;
  const engines = new Set([
    registryHost(POD_NET_IMAGE),
    registryHost(hostNetImage(spec)),
  ]);
  return engines.has(registryHost(imageRef)) ? host : undefined;
}

/** What the tailnet join check needs of a context — one container's or a pod's. */
interface JoinContext {
  spec: HostSpec;
  target: SshTarget;
  tailscale: TailscaleClient;
  project: string;
  /** `false` for a pod's `net`, which runs no sshd (the members' sshds are on their own ports). */
  requireSshd?: boolean;
  /** The device id the pod's record holds: what a removal or a keep names before any name pattern does. */
  deviceId?: string | undefined;
}

function joinContext(ctx: ContainerContext): JoinContext {
  return {
    spec: ctx.input.spec,
    target: ctx.target,
    tailscale: ctx.tailscale!,
    project: ctx.plan.project,
  };
}

/**
 * The public route never answered: print the container's non-secret state
 * (compose status, a bounded log tail, processes, listeners) so the run
 * log says WHY before the provision fails. Best effort — a failure here is
 * logged, never thrown over the real error.
 */
async function logContainerDiagnostics(
  deps: Pick<ContainerDeps, "ssh" | "log">,
  target: SshTarget,
  project: string,
  container?: string,
): Promise<void> {
  deps.log(
    "verify: public route failed; collecting non-secret app diagnostics",
  );
  try {
    await deps.ssh.run(target, containerDiagnosticsScript(project, container), {
      log: deps.log,
    });
  } catch (diagnosticError) {
    deps.log(
      `verify: app diagnostics unavailable: ${(diagnosticError as Error).message}`,
    );
  }
}

/**
 * The device `hostname` is online as `container` (the single container's
 * `{project}-app-1`, a pod's `{project}-net-1`), or it is re-joined with a
 * fresh key. The state volume keeps the node key across recreates, so a
 * still-valid device reconnects as ITSELF (stable URL); only when it does
 * not come up under the rendered name is it re-authenticated through the
 * entrypoint-managed daemon — no key is written to any file.
 */
async function ensureJoined(
  ctx: JoinContext,
  deps: ContainerDeps,
  container: string,
  hostname: string,
): Promise<{ deviceId: string | undefined }> {
  const probeOpts = { requireSshd: ctx.requireSshd ?? true };
  const probe = parseTailscaleProbe(
    await deps.ssh.run(ctx.target, tailscaleProbeScript(container, probeOpts)),
  );
  const candidates = await listContainerDevices(hostname, ctx.tailscale);
  // A `-N` registration is a duplicate of THIS pod only when no other pod's
  // record holds it (login `al-2`'s `dev-al-2` beside `dev-al`).
  const claims = candidates.some((d) => d.name.split(".")[0] !== hostname)
    ? parseDeviceClaims(
        await deps.ssh.run(
          ctx.target,
          deviceClaimsScript(ctx.spec, ctx.project),
        ),
      )
    : NO_DEVICE_CLAIMS;
  const devices = selectContainerDevices(hostname, candidates, claims);
  const exact = devices.filter((d) => d.name.split(".")[0] === hostname);
  const suffixed = devices.filter((d) => d.name.split(".")[0] !== hostname);
  const exactOnlineDevice = exact.find((d) => d.online === true);
  const exactOnline = exactOnlineDevice !== undefined;

  // A healthy exact-name container can keep its registration, but any
  // suffixed duplicate must go. The API's `online` field is authoritative
  // when it is present; older test/API responses without it remain
  // compatible with the remote probe.
  if (
    probe.online &&
    probe.hostname === hostname &&
    (exactOnline ||
      exact.some((d) => d.online === undefined) ||
      exact.length === 0)
  ) {
    if (
      suffixed.length &&
      podDeviceEffects(
        podDeviceStateOf({
          deviceId: ctx.deviceId,
          duplicates: suffixed.length,
        }),
        "duplicate_seen",
      ).includes("remove-duplicates")
    ) {
      const removed = await removeContainerDevices(hostname, ctx.tailscale, {
        log: deps.log,
        keep: (d) =>
          d.name.split(".")[0] === hostname || d.id === exactOnlineDevice?.id,
        claims,
      });
      if (removed.failed.length)
        throw new Error(
          `Tailscale duplicate cleanup failed for "${hostname}": could not remove ${removed.failed.map((d) => d.name).join(", ")}; the exact hostname cannot be guaranteed to resolve to the online device`,
        );
    }
    deps.log(
      `tailscale: ${container} is online as ${hostname} (local ${probe.ip}; API ${exactOnlineDevice?.addresses?.join(",") || "no address"}, last seen ${exactOnlineDevice?.lastSeen || "unknown"}) — keeping the existing device`,
    );
    return { deviceId: (exactOnlineDevice ?? exact[0])?.id };
  }
  deps.log(
    `tailscale: ${container} is not online as ${hostname} (hostname "${probe.hostname}", online ${probe.online}) — re-authenticating with a fresh key`,
  );
  // A device still registered under the name would make the re-join come
  // up as `hostname-1`; remove it first (exact match only, tailscale.ts).
  const removed = await removeContainerDevices(hostname, ctx.tailscale, {
    log: deps.log,
    deviceId: ctx.deviceId,
    claims,
  });
  if (removed.failed.length)
    throw new Error(
      `Tailscale duplicate cleanup failed for "${hostname}": could not remove ${removed.failed.map((d) => d.name).join(", ")}; the exact hostname cannot be guaranteed to resolve to the online device`,
    );
  const key = await mintContainerAuthKey(
    ctx.spec,
    ctx.tailscale,
    `orchestrator container ${ctx.project} re-join`,
  );
  await deps.ssh.run(
    ctx.target,
    tailscaleRejoinScript(container, hostname, key),
    { log: deps.log },
  );
  const joined = parseTailscaleProbe(
    await deps.ssh.run(ctx.target, tailscaleProbeScript(container, probeOpts)),
  );
  if (!joined.online || !joined.ip || joined.hostname !== hostname)
    throw new VerifyError(
      `Tailscale re-join failed for "${hostname}": ${container} is "${joined.hostname || "unnamed"}", online ${joined.online}, IP "${joined.ip || "none"}"; the exact hostname is not guaranteed to resolve to the online device`,
    );
  let lastDiagnostic =
    "the API does not show an online exact-name device after re-joining";
  const registration = ctx.spec.access.tailscale!.registration;
  const waits = registrationWaits(registration);
  for (let attempt = 1; attempt <= registration.attempts; attempt++) {
    try {
      const registered = await listContainerDevices(hostname, ctx.tailscale);
      const now = registered.find(
        (d) => d.name.split(".")[0] === hostname && d.online === true,
      );
      if (now) {
        deps.log(
          `tailscale: ${container} re-joined as ${hostname} (${joined.ip}) — exact hostname restored`,
        );
        return { deviceId: now.id };
      }
      lastDiagnostic =
        "the API does not show an online exact-name device after re-joining";
    } catch (e) {
      lastDiagnostic = `the API check failed: ${
        e instanceof Error ? e.message : String(e)
      }`;
    }
    deps.log(
      `tailscale: ${lastDiagnostic} for "${hostname}" (attempt ${attempt}/${registration.attempts})`,
    );
    if (attempt < registration.attempts) await deps.sleep(waits[attempt - 1]!);
  }
  throw new VerifyError(
    `Tailscale re-join verification failed for "${hostname}": ${lastDiagnostic} after ${registration.attempts} API checks; the exact hostname is not guaranteed to resolve to the online device`,
  );
}

// ── sync ─────────────────────────────────────────────────────────────────────

export interface SyncResult {
  plan: ContainerPlan;
  branch: string;
  summary: string;
  concurrencyKey: string;
}

/**
 * `factory-sync` inside the container as `repo.user`, with the environment
 * REBUILT from nothing: `docker exec` inherits the container's whole config
 * env (every reserved value) regardless of `-u`, so `env -i` drops it and
 * ONLY `hooks.env` names are put back — the same allow-list the entrypoint
 * applies to provision hooks. Then the ssh key source is
 * re-fetched through the entrypoint's own function (sourced, no `main`).
 */
export function syncScript(c: {
  paths: ContainerPaths;
  project: string;
  repoUser: string;
  branch: string;
  hooksEnv: readonly string[];
}): string {
  const container = `${c.project}-app-1`;
  const passthrough = passthroughWords(c.hooksEnv);
  const inner = `exec env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/home/${word(c.repoUser)} USER=${word(c.repoUser)} LOGNAME=${word(c.repoUser)} FACTORY_MANIFEST=/opt/factory/manifest.json ${passthrough} factory-sync ${shellQuote(c.branch)}`;
  return `${lockPreamble(c.paths, "sync")}
if ! docker ps --quiet --filter ${shellQuote(`name=^${container}$`)} 2>/dev/null | grep -q .; then
  echo "::error::no running environment for project ${dq(c.project)} — run provision first" >&2
  exit 3
fi
docker exec -u ${shellQuote(c.repoUser)} ${shellQuote(container)} sh -c ${shellQuote(inner)}
docker exec ${shellQuote(container)} bash -c 'FACTORY_ENTRYPOINT_SOURCED=1 . /opt/factory/entrypoint.sh; factory_read_config; ensure_repo_user; write_ssh_keysource; prefetch_authorized_keys'
`;
}

export async function sync(
  input: ContainerInput,
  deps: ContainerDeps,
  opts: { branch?: string | undefined } = {},
): Promise<SyncResult> {
  assertNotOffboarding(input, "sync");
  assertMemberAllowed(input.manifest, input.fleet);
  const ctx = await openContainer(input, deps);
  const { manifest, spec } = input;
  const branch =
    opts.branch ?? manifest.sync.branch ?? manifest.repo.defaultBranch;
  deps.log(`sync: ${ctx.plan.project} ← origin/${branch}`);
  await deps.ssh.run(
    ctx.target,
    syncScript({
      paths: ctx.paths,
      project: ctx.plan.project,
      repoUser: manifest.repo.user,
      branch,
      hooksEnv: manifest.hooks.env,
    }),
    { log: deps.log },
  );
  if (ctx.tailscale && ctx.plan.tailscaleHostname)
    await ensureJoined(
      joinContext(ctx),
      deps,
      `${ctx.plan.project}-app-1`,
      ctx.plan.tailscaleHostname,
    );
  await publishContainerDns({
    spec,
    plan: ctx.plan,
    tunnelId: ctx.tunnelId,
    serverIp: ctx.serverIp,
    secrets: ctx.secrets,
    fetch: deps.fetch,
    log: deps.log,
    deps,
  });
  return {
    plan: ctx.plan,
    branch,
    summary: renderSyncSummary({ manifest, plan: ctx.plan, branch }),
    concurrencyKey: ctx.key,
  };
}

// ── teardown / purge ─────────────────────────────────────────────────────────

export interface TeardownResult {
  plan: ContainerPlan;
  volumesRemoved: boolean;
  summary: string;
  concurrencyKey: string;
  /** What the removal of the pod's stage does, or would do (`--dry-run`), by name. */
  steps?: Step[] | undefined;
}

/**
 * `compose down`, with `-v` ONLY when volumes are to go (teardown
 * keeps them by default; purge always removes them). Works over a legacy
 * project too: `docker compose -p <project> down` finds the stack by label
 * when the generated file is absent. Every generated file is removed; the
 * route goes with the file (Traefik watches the directory).
 */
/**
 * A purge's last word on the volumes: what still carries the project's label and its name goes too. A teardown before
 * it removed the containers and kept these, so neither the stage nor compose knows of them any more. A cache volume the
 * pod shares can carry the label (compose puts it on what it makes) but never the name: it stays.
 */
export function purgeVolumesScript(project: string): string {
  const q = shellQuote;
  return `for v in $(for l in com.docker.compose.project hq.pod; do docker volume ls -q --filter label="$l"=${q(project)}; done | sort -u); do
  case "$v" in ${q(`${project}_`)}*) docker volume rm "$v" >/dev/null; echo "removed volume $v" ;; esac
done
`;
}

function teardownScript(c: {
  paths: ContainerPaths;
  project: string;
  removeVolumes: boolean;
  /** The pod's stage held the containers and is removed already: only the files are left. */
  declared?: boolean;
}): string {
  const v = c.removeVolumes ? " -v" : "";
  const { paths } = c;
  const files = `rm -f ${shellQuote(paths.routes)} ${shellQuote(paths.envFile)} ${shellQuote(paths.composeEnv)} ${shellQuote(paths.manifest)} ${shellQuote(paths.compose)} ${shellQuote(paths.gitToken)} ${shellQuote(paths.record)}
rmdir ${shellQuote(paths.dir)} 2>/dev/null || true
`;
  const purge = c.removeVolumes ? purgeVolumesScript(c.project) : "";
  if (c.declared)
    return `${lockPreamble(paths, c.removeVolumes ? "purge" : "teardown")}
${purge}${files}`;
  return `${lockPreamble(paths, c.removeVolumes ? "purge" : "teardown")}
${traefikLeaveScript(c.project)}
if [ -f ${shellQuote(paths.compose)} ]; then
  ${composeCmd(paths, c.project)} down --remove-orphans${v}
elif docker ps -a --filter ${shellQuote(`label=com.docker.compose.project=${c.project}`)} --format '{{.ID}}' | grep -q .; then
  docker compose -p ${shellQuote(c.project)} down --remove-orphans${v}
else
  echo "no environment found for project ${dq(c.project)}"
fi
${purge}${files}`;
}

async function down(
  input: ContainerInput,
  deps: ContainerDeps,
  removeVolumes: boolean,
  opts: { dryRun?: boolean } = {},
): Promise<TeardownResult> {
  const ctx = await openContainer(input, deps);
  const { plan } = ctx;
  const { spec } = input;
  const declared = declaresComposeRuntime(spec);
  if (opts.dryRun === true) {
    if (!declared)
      throw new ActionNeededError(
        `host ${spec.id} runs its containers with compose over ssh, which has no preview of a removal: run the verb without --dry-run`,
      );
    const steps = await removePod(spec, deps, plan.project, {
      removeVolumes,
      dryRun: true,
    });
    return {
      plan,
      volumesRemoved: false,
      summary: "",
      concurrencyKey: ctx.key,
      steps,
    };
  }
  deps.log(
    `${removeVolumes ? "purge" : "teardown"}: ${plan.project} (volumes ${removeVolumes ? "REMOVED" : "kept"})`,
  );
  const steps = declared
    ? await removePod(spec, deps, plan.project, { removeVolumes })
    : undefined;
  await deps.ssh.run(
    ctx.target,
    teardownScript({
      paths: ctx.paths,
      project: plan.project,
      removeVolumes,
      declared,
    }),
    { log: deps.log },
  );
  await removeContainerDns({
    spec,
    plan,
    secrets: ctx.secrets,
    fetch: deps.fetch,
    log: deps.log,
    deps,
  });
  if (ctx.tailscale && plan.tailscaleHostname) {
    try {
      const r = await removeContainerDevices(
        plan.tailscaleHostname,
        ctx.tailscale,
        { log: deps.log },
      );
      if (r.failed.length)
        deps.log(
          `::warning::${r.failed.length} tailnet device(s) could not be removed`,
        );
    } catch (e) {
      deps.log(
        `::warning::tailnet device removal failed — the record for ${plan.tailscaleHostname} remains (${(e as Error).message})`,
      );
    }
  }
  return {
    plan,
    volumesRemoved: removeVolumes,
    summary: renderTeardownSummary({ plan, volumesRemoved: removeVolumes }),
    concurrencyKey: ctx.key,
    steps,
  };
}

/** `teardown` honours `teardown.preserveVolumes` (default true). */
export function teardown(
  input: ContainerInput,
  deps: ContainerDeps,
  opts: { dryRun?: boolean } = {},
): Promise<TeardownResult> {
  return down(input, deps, !input.manifest.teardown.preserveVolumes, opts);
}

/** `purge` removes the volumes regardless — the database, the clone, the keys. */
export function purge(
  input: ContainerInput,
  deps: ContainerDeps,
  opts: { dryRun?: boolean } = {},
): Promise<TeardownResult> {
  return down(input, deps, true, opts);
}

// ── the pod ────────────────────────────────────────────────────

/**
 * The pod verbs — `provisionPod`, `selectPod`, `syncPod`, `teardownPod`,
 * `purgePod` — beside the single-container ones, dispatched on
 * `input.kind`. The shape is the same (open the host, one remote script
 * under the pod's flock, the runner-side checks), with the pod's
 * differences kept structural:
 *
 *   - ONE tailnet device, `net`'s (`pod.tailscaleHostname`); no auth key in
 *     any file; `ensureJoined` targets `{project}-net-1`;
 *   - every member's files are rendered, staged as `<file>.tmp`, compared
 *     and installed under the flock; only members whose files or sha
 *     changed are `--force-recreate`d (`--no-deps`, so `net` — and with it
 *     every other member's namespace — is never recreated under them);
 *   - the SELECTION is decided on the host, inside the flock, from the
 *     previous record (a concurrent `factory-pod-select` is never reverted);
 *   - nothing outside `purgePod` runs `down` with `-v`.
 */
export interface PodMember extends PodMemberInput {
  identity: ActorIdentity;
}

interface PodContext {
  input: PodInput;
  pod: PodPlan;
  /** The AUTHORISED members (a subset of `input.members`), in fleet order. */
  members: PodMember[];
  /**
   * What `pod` was planned from — the read narrowed to the authorised entries
   * — and every authorised candidate (running members and unstarted on-demand
   * ones), so a verb that learns the host's record (ledger, started members)
   * can plan again (`replanForHost`).
   */
  planned: { read: FleetRead; kept: PodMemberInput[] };
  paths: PodPaths;
  secrets: Record<string, string>;
  target: SshTarget;
  tunnelId: string | undefined;
  serverIp: string | undefined;
  tailscale: TailscaleClient | undefined;
  key: string;
}

/** The pod compose invocation: no `--env-file` — the reserved sets travel as compose `env_file`s. */
function podComposeCmd(paths: PodPaths, project: string): string {
  return `docker compose -p ${shellQuote(project)} -f ${shellQuote(paths.compose)}`;
}

/**
 * A DEFINITIVE denial: the login is not on the entry's
 * `users` list, or the org API answered 404 for it — to a requester who
 * CAN see the org (`authorizeAccess` surfaces a redirected requester as
 * 302, and `assertOrgsVisible` below refuses a mistyped or invisible org
 * before any member is checked). Anything else — no App installation, a
 * 302/401/403/5xx — is not a verdict on membership and must never
 * silently shrink a developer's pod.
 */
function isDefinitiveDenial(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return (
    /is not on access\.github\.users \[/.test(m) ||
    /is not a member of the .+ org \(HTTP 404\)$/.test(m)
  );
}

/**
 * `GET /orgs/{org}` once per distinct org the pod's entries name, with the
 * host's GitHub App: anything but 200 (a mistyped org, a token that
 * cannot see it) throws BEFORE the member loop, so a 404 from the
 * membership endpoint is a verdict on the login, never on the token.
 * Entries authorised by `users` alone need no call.
 */
async function assertOrgsVisible(
  blocks: readonly GithubAccess[],
  user: string,
  c: { fetch: ContainerDeps["fetch"]; orgToken: OrgTokenSource },
): Promise<void> {
  const orgs = new Set<string>();
  for (const gh of blocks)
    if (gh?.org && !gh.users?.includes(user)) orgs.add(gh.org);
  for (const org of orgs) {
    const token = await c.orgToken(org);
    const res = await c.fetch(`${GITHUB_API}/orgs/${encodeURIComponent(org)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
      },
      redirect: "manual",
    });
    if (res.status !== 200)
      throw new Error(
        `the org ${org} is not visible to the host's GitHub App (GET /orgs/${org} → HTTP ${res.status}): a mistyped org, or an org the App is not installed on — no membership verdict is possible, nothing is changed`,
      );
  }
}

/** A workspace entry's `access.github`: the fleet entry, by slug. */
function workspaceAccess(read: FleetRead, slug: string): GithubAccess {
  const entry = read.fleet.repos.find(
    (r) => normaliseRepoUrl(r.url)?.slug === slug,
  );
  return entry?.access.github;
}

/** The running members of a pod plan, each with the authorised candidate's manifest, its paths and the identity it acts as. */
function podMembersFor(
  pod: PodPlan,
  kept: readonly PodMemberInput[],
  paths: PodPaths,
  user: string,
  env: NodeJS.ProcessEnv,
): PodMember[] {
  return pod.members.map((plan) => {
    const m = kept.find((k) => k.plan.slug === plan.slug)!;
    return {
      ...m,
      plan,
      paths: paths.member(plan.service),
      identity: actorIdentity(m.manifest, user, env),
    };
  });
}

export async function openPod(
  input: PodInput,
  deps: ContainerDeps,
  opts: { verb: "provision" | "sync" | "teardown" | "purge" | "select" },
): Promise<PodContext> {
  const { spec, user } = input;
  // Taking a pod DOWN never waits on the grant (an offboarding must work);
  // everything that runs or writes member content does.
  if (opts.verb !== "teardown" && opts.verb !== "purge")
    for (const m of input.members) assertMemberAllowed(m.manifest, m.fleet);
  const key = concurrencyKey(spec.id, user);
  deps.log(
    `pod ${input.pod.project} on host ${spec.id} (${key}): ${input.members.map((m) => m.plan.slug).join(", ")}`,
  );
  const opened = await openHostStack(spec, deps);
  const names = new Set<string>();
  for (const m of input.members)
    for (const n of containerSecretNames(spec, m.manifest)) names.add(n);
  let optional = [
    ...optionalContainerSecretNames(spec),
    ...input.members.flatMap((m) => m.manifest.env.optionalSecrets),
  ];
  // A PER-DEVELOPER egress secret (`perDeveloper: true`) is the pod owner's
  // own: the store is read under `NAME__<LOGIN>` (egress.ts) in the place
  // of the bare NAME — required where a member lists NAME in `env.secrets`
  // (a missing one is the MissingSecretsError naming the developer's name),
  // optional where every member lists it under `env.optionalSecrets`. The
  // bare NAME is neither asked for nor kept: a shared value never stands in
  // for a developer's (that would hand every pod on the host one identity).
  const perDeveloper = podPerDeveloperSecrets(
    input.members.map((m) => m.manifest),
    user,
  );
  for (const [name, stored] of perDeveloper) {
    const required = input.members.some((m) =>
      m.manifest.env.secrets.includes(name),
    );
    names.delete(name);
    optional = optional.filter((n) => n !== name);
    if (required) names.add(stored);
    else optional.push(stored);
  }
  const secrets = await resolveContainerSecrets(opened, names, optional);
  for (const [name, stored] of perDeveloper) {
    const value = secrets[stored];
    delete secrets[name];
    delete secrets[stored];
    if (value !== undefined && value !== "") secrets[name] = value;
  }
  const auth = {
    fetch: deps.fetch,
    orgToken: orgTokenSource(spec, secrets, deps.fetch),
    log: deps.log,
  };

  // Membership. Offboarding (`--by`): the dispatcher must be an admin of
  // every member's org; the target is not consulted. `select`: the actor
  // is authorised for the ENTRY alone (the pod is what the host holds).
  // Otherwise every candidate is checked and a DEFINITIVE denial makes it
  // "not a member" — silently, like fleet-sync — while any other failure
  // throws, so a transient GitHub error never shrinks a pod.
  // WORKSPACE entries are authorised too (their clone is made with the
  // pod's credential): a definitive denial drops the workspace from THIS
  // developer's pod, anything else throws — exactly like a member.
  const workspaces = input.read.repos.filter((r) => r.kind === "workspace");
  const droppedWorkspaces = new Set<string>();
  let kept: PodMemberInput[];
  if (input.by && input.by !== user) {
    for (const m of input.members)
      await authorizeOffboarder(m.manifest, input.by, user, auth);
    for (const w of workspaces)
      await authorizeOffboarderFor(
        workspaceAccess(input.read, w.slug),
        input.by,
        user,
        auth,
      );
    kept = input.members;
  } else if (opts.verb === "select") {
    const entry = input.members.find((m) => m.plan.slug === input.entry);
    if (!entry)
      throw new Error(
        `container select: --entry ${input.entry ?? "<none>"} is not a container member of ${input.fleetPath} (members: ${input.members.map((m) => m.plan.slug).join(", ")})`,
      );
    await authorizeActor(entry.manifest, user, auth);
    kept = input.members;
  } else {
    await assertOrgsVisible(
      [
        ...input.members.map((m) => m.manifest.access.github),
        ...workspaces.map((w) => workspaceAccess(input.read, w.slug)),
      ],
      user,
      auth,
    );
    kept = [];
    for (const m of input.members) {
      try {
        await authorizeActor(m.manifest, user, auth);
        kept.push(m);
      } catch (e) {
        if (!isDefinitiveDenial(e)) throw e;
        if (input.entry === m.plan.slug)
          throw new Error(
            `container ${opts.verb} --entry ${m.plan.slug}: ${(e as Error).message}`,
          );
        deps.log(
          `pod ${input.pod.project}: ${m.plan.slug} is not a member of ${user}'s pod — ${(e as Error).message}`,
        );
      }
    }
    if (kept.length === 0)
      throw new Error(
        `${user} is not authorised for any repo in ${input.fleetPath} (${input.members.map((m) => m.plan.slug).join(", ")}) — nothing to ${opts.verb}`,
      );
    for (const w of workspaces) {
      try {
        await authorizeAccess(workspaceAccess(input.read, w.slug), user, auth);
      } catch (e) {
        if (!isDefinitiveDenial(e)) throw e;
        droppedWorkspaces.add(w.slug);
        deps.log(
          `pod ${input.pod.project}: ${w.slug} (workspace) is not a member of ${user}'s pod — ${(e as Error).message}`,
        );
      }
    }
  }

  // Re-plan when membership shrank: the compose, the union, the selection
  // and the workspace set are over the AUTHORISED entries only.
  let pod = input.pod;
  let plannedRead = input.read;
  if (kept.length !== input.members.length || droppedWorkspaces.size > 0) {
    const slugs = new Set(kept.map((m) => m.plan.slug));
    plannedRead = {
      ...input.read,
      repos: input.read.repos.filter((r) =>
        r.kind === "workspace"
          ? !droppedWorkspaces.has(r.slug)
          : slugs.has(r.slug),
      ),
    };
    pod = planPod(plannedRead, user, spec, {
      entry: input.entry,
      zone: input.zone,
    });
  }
  const paths = podPaths(spec, pod.project);
  const members = podMembersFor(pod, kept, paths, user, deps.env);

  const outputs = await opened.stack.outputs();
  const t = targetFromOutputs(spec, outputs);
  // Over the tailnet when the host spec says so (host/engine.ts
  // `resolveSshTarget`). A container verb runs many ssh calls, so the
  // ephemeral runner node — if this call joined one — is left by the
  // workflow's last step, not here.
  const { target } = await resolveSshTarget(spec, deps, secrets, t);
  return {
    input,
    pod,
    members,
    planned: { read: plannedRead, kept },
    paths,
    secrets,
    target,
    tunnelId: t.tunnelId,
    serverIp: t.serverIp,
    tailscale: tailscaleClient(spec, secrets, deps.fetch),
    key,
  };
}

// ── the pod record (container.json v2) ───────────────────────────────────

export interface PodRecordMember {
  kind: "container";
  slug: string;
  url: string;
  name: string;
  service: string;
  container: string;
  sshPort: number;
  ports: number[];
  hostnames: string[];
  health: string;
  netns: "shared" | "isolated";
  preserveVolumes: boolean;
  /** `/workspace/<name>` — where every member sees this checkout when it is a sibling. Readers of records an older engine wrote fall back to `"/workspace/" + .name`. */
  path: string;
  /** Mounted in every member (`pod.siblings` and this entry's `pod.sibling`). */
  sibling: boolean;
  fleet: { ref: string; sha: string; devcontainerPath: string };
}

interface PodRecordWorkspace {
  kind: "workspace";
  slug: string;
  url: string;
  name: string;
  path: string;
  fleet: { ref: string; sha: string };
}

/**
 * `container.json` v2 — bind-mounted `:ro` as `/opt/factory/pod.json` in
 * `net` and every member (the image's `factory-select`, `factory-start`
 * and `main_net` read it). Top-level `repo` = the SELECTED member, so a
 * rolled-back engine's `jq -r '.repo.url'` still sees a holder. No secret
 * ever enters it. `selected`/`selectedAt`/`repo`/`pod.frontDoor.target`
 * are STAMPED on the host inside the flock (`provisionPodScript`) and
 * rewritten in place by `factory-pod-select`; the values rendered here are
 * the plan's answer for the inputs given.
 */
export interface PodRecord {
  v: 2;
  kind: "pod";
  project: string;
  user: string;
  source: "fleet";
  repo: { url: string; slug: string; name: string };
  pod: {
    net: string;
    hostname: string;
    tailscaleHostname: string;
    frontDoor: { port: 22; target: number };
    /** The ssh-port ledger (stable ports): each container entry's port and every released one. Absent in a record an older engine wrote — its members' `sshPort`s are then the ledger. */
    sshLedger?: SshLedger;
    /** The `pod.start: on-demand` members running in this pod (by slug) — kept so a later provision or sync does not stop them. Absent when none. */
    started?: string[];
    /** An on-demand member a select started and has not verified yet (pod-member-start-lifecycle.ts): written with `started`, dropped when it is promoted or reverted. Absent otherwise. */
    starting?: PodStartingIntent;
    /** The tailnet device `net` registered, by id: what a removal or a keep names. Written after a verified join; absent until one. */
    tailscaleDeviceId?: string;
    /**
     * The public names this pod owns in DNS: `published` is what the last run wrote
     * successfully; `pendingPrune` is the set a run decided to remove BEFORE it called DNS, so a
     * crash or a refused call is finished by the next run. Absent in a record an older engine wrote
     * (its members' `hostnames` are then what was published).
     */
    dns?: { published: string[]; pendingPrune?: string[] };
  };
  /** Set while a teardown or purge is removing the pod and not everything is gone yet (DNS names, the tailnet device); the record is deleted last. */
  phase?: "tearing-down";
  /** Set by `fleet sync` when every entry definitively denies the owner: when it first saw so. Absent while the owner is allowed; a provision writes a record without it. */
  membership?: { state: "unauthorised"; since: string };
  /** The pod's coordination space and checkout (named for the fleet's coordination repository, `pod.default` else the first enabled; every repo of the pod is tracked in it); absent only for a fleet with nothing enabled. `GATEWAY_WORKSPACE` comes from here. */
  coordination?: { slug: string; space: string; path: string };
  /** The HQ when it is one of the pod's entries: the checkout a session opens in first (`path` is `/workspace/<name>`). Absent otherwise; a record an older engine wrote has none, and the first session then opens at the shared root. */
  hq?: { slug: string; path: string };
  selected: string;
  selectedAt: string;
  repos: (PodRecordMember | PodRecordWorkspace)[];
}

export type AnyContainerRecord = ContainerRecord | PodRecord;

export function isPodRecord(r: AnyContainerRecord): r is PodRecord {
  return r.v === 2;
}

export function podRecord(c: {
  pod: PodPlan;
  members: readonly Pick<PodMember, "plan" | "fleet">[];
  /** ISO time of this choice; the host keeps the previous one when the selection is unchanged. */
  selectedAt: string;
  /** What the previous record learned that a plan cannot know: the device id and the DNS names. Carried so a provision never forgets it. */
  carry?:
    | Pick<PodRecord["pod"], "tailscaleDeviceId" | "dns" | "starting">
    | undefined;
}): PodRecord {
  const { pod } = c;
  const selected =
    pod.members.find((m) => m.slug === pod.selected) ?? pod.members[0]!;
  return {
    v: 2,
    kind: "pod",
    project: pod.project,
    user: pod.user,
    source: "fleet",
    repo: { url: selected.url, slug: selected.slug, name: selected.name },
    pod: {
      net: pod.net,
      hostname: pod.apex,
      tailscaleHostname: pod.tailscaleHostname,
      frontDoor: { port: 22, target: selected.sshPort },
      sshLedger: pod.sshLedger,
      ...(pod.started?.length ? { started: pod.started } : {}),
      ...(c.carry?.tailscaleDeviceId
        ? { tailscaleDeviceId: c.carry.tailscaleDeviceId }
        : {}),
      ...(c.carry?.dns ? { dns: c.carry.dns } : {}),
      ...(c.carry?.starting ? { starting: c.carry.starting } : {}),
    },
    ...(pod.coordination ? { coordination: pod.coordination } : {}),
    ...(pod.hq ? { hq: pod.hq } : {}),
    selected: selected.slug,
    selectedAt: c.selectedAt,
    repos: [
      ...c.members.map(
        (m): PodRecordMember => ({
          kind: "container",
          slug: m.plan.slug,
          url: m.plan.url,
          name: m.plan.name,
          service: m.plan.service,
          container: m.plan.container,
          sshPort: m.plan.sshPort,
          ports: m.plan.ports,
          hostnames: m.plan.hostnames,
          health: m.plan.health,
          netns: m.plan.netns,
          preserveVolumes: m.plan.preserveVolumes,
          path: m.plan.path,
          sibling: pod.siblings && m.plan.sibling,
          fleet: m.fleet
            ? {
                ref: m.fleet.ref,
                sha: m.fleet.sha,
                devcontainerPath: m.fleet.devcontainerPath,
              }
            : m.plan.fleet,
        }),
      ),
      ...pod.workspaces.map(
        (w): PodRecordWorkspace => ({
          kind: "workspace",
          slug: w.slug,
          url: w.url,
          name: w.name,
          path: w.path,
          fleet: w.fleet,
        }),
      ),
    ],
  };
}

/**
 * The ssh-port ledger a pod's record holds: its own `pod.sshLedger`, else —
 * a record an earlier engine wrote — the ports its members run on (adopted
 * as the ledger, so no existing pod's port ever changes). `undefined` for a
 * pod with no pod record: its first ledger is the positional default.
 */
export function ledgerFromRecord(
  record: AnyContainerRecord | undefined,
): SshLedger | undefined {
  if (!record || !isPodRecord(record)) return undefined;
  if (record.pod?.sshLedger) return record.pod.sshLedger;
  const assigned: Record<string, number> = {};
  for (const r of record.repos)
    if (r.kind === "container") assigned[r.slug] = r.sshPort;
  return { assigned, released: [] };
}

/** The `pod.start: on-demand` members the record says are running. */
export function startedFromRecord(
  record: AnyContainerRecord | undefined,
): string[] {
  return record && isPodRecord(record) ? (record.pod?.started ?? []) : [];
}

/**
 * Plans the pod AGAIN with what only the host knows — its record's ssh-port
 * ledger and its started on-demand members — over the same authorised
 * candidates `openPod` planned from. A host with no pod record keeps the
 * plan it has (the positional default, which becomes the first ledger).
 */
function replanForHost(
  ctx: PodContext,
  record: AnyContainerRecord | undefined,
  deps: Pick<ContainerDeps, "env">,
): { pod: PodPlan; members: PodMember[] } {
  if (!record || !isPodRecord(record))
    return { pod: ctx.pod, members: ctx.members };
  const { input } = ctx;
  const pod = planPod(ctx.planned.read, input.user, input.spec, {
    entry: input.entry,
    zone: input.zone,
    started: startedFromRecord(record),
    sshLedger: ledgerFromRecord(record),
  });
  return {
    pod,
    members: podMembersFor(
      pod,
      ctx.planned.kept,
      ctx.paths,
      input.user,
      deps.env,
    ),
  };
}

/** The carry with the pending DNS removals of THIS plan. */
function carryWithDns(
  previous: AnyContainerRecord | undefined,
  pending: readonly string[],
):
  | Pick<PodRecord["pod"], "tailscaleDeviceId" | "dns" | "starting">
  | undefined {
  const carried = carriedFromRecord(previous);
  const dns = dnsForRecord(previous, pending);
  const out = {
    ...(carried?.tailscaleDeviceId
      ? { tailscaleDeviceId: carried.tailscaleDeviceId }
      : {}),
    ...(carried?.starting ? { starting: carried.starting } : {}),
    ...(dns ? { dns } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

/** What a previous record learned that a plan cannot know (see `podRecord`'s `carry`). */
function carriedFromRecord(
  record: AnyContainerRecord | undefined,
):
  | Pick<PodRecord["pod"], "tailscaleDeviceId" | "dns" | "starting">
  | undefined {
  if (!record || !isPodRecord(record) || !record.pod) return undefined;
  const { tailscaleDeviceId, dns, starting } = record.pod;
  if (!tailscaleDeviceId && !dns && !starting) return undefined;
  return {
    ...(tailscaleDeviceId ? { tailscaleDeviceId } : {}),
    ...(dns ? { dns } : {}),
    ...(starting ? { starting } : {}),
  };
}

/** The start a select recorded and did not finish (`pod.starting`), if any. */
function startingFromRecord(
  record: AnyContainerRecord | undefined,
): PodStartingIntent | undefined {
  const s = record && isPodRecord(record) ? record.pod?.starting : undefined;
  return s && typeof s.slug === "string" && s.slug ? s : undefined;
}

/** The tailnet device id the pod's record holds. */
function deviceIdFromRecord(
  record: AnyContainerRecord | undefined,
): string | undefined {
  return record && isPodRecord(record)
    ? record.pod?.tailscaleDeviceId
    : undefined;
}

/**
 * A small, atomic edit of the pod's record under its flock: `patch` is merged into it (objects
 * deep, arrays replaced) and each `unset` jq path is deleted. The record is written IN PLACE (the
 * containers bind-mount it) and only while it exists and is not being torn down.
 */
export function podRecordPatchScript(c: {
  paths: PodPaths;
  patch: object;
  unset?: readonly string[] | undefined;
}): string {
  const q = shellQuote;
  const { paths } = c;
  const del = (c.unset ?? []).map((p) => ` | del(${p})`).join("");
  return `${lockPreamble(paths, "record")}if [ -f ${q(paths.record)} ] && [ "$(jq -r '.phase // ""' ${q(paths.record)} 2>/dev/null)" != tearing-down ]; then
  jq --argjson patch ${q(JSON.stringify(c.patch))} '. * $patch${del}' ${q(paths.record)} > ${q(`${paths.record}.patch`)} && cat ${q(`${paths.record}.patch`)} > ${q(paths.record)}
  rm -f ${q(`${paths.record}.patch`)}
  echo "pod-record-patched=1"
fi
`;
}

/**
 * Remove a pod's tailnet device: the one its record names by id, and the duplicates of its own
 * name no OTHER pod's record holds (the claims are read from the host's records) — never a
 * device another pod owns, whatever its name looks like.
 */
export async function removePodDevices(c: {
  spec: HostSpec;
  target: SshTarget;
  tailscale: TailscaleClient;
  project: string;
  hostname: string;
  record: AnyContainerRecord | undefined;
  deps: Pick<ContainerDeps, "ssh" | "log">;
}): Promise<RemoveDevicesResult> {
  const claims: DeviceClaims = parseDeviceClaims(
    await c.deps.ssh.run(c.target, deviceClaimsScript(c.spec, c.project)),
  );
  // What the machine asks for when the pod goes: the recorded device by id, then the
  // duplicates of its own name.
  const deviceId = deviceIdFromRecord(c.record);
  const effects = podDeviceEffects(
    podDeviceStateOf({ deviceId, duplicates: 0 }),
    "pod_removed",
  );
  return removeContainerDevices(c.hostname, c.tailscale, {
    log: c.deps.log,
    deviceId: effects.includes("remove-by-id") ? deviceId : undefined,
    claims,
  });
}

/** After a verified join: the pod's device id goes into its record, once. */
async function recordDeviceId(
  deps: Pick<ContainerDeps, "ssh" | "log">,
  target: SshTarget,
  paths: PodPaths,
  joined: string | undefined,
  recorded: string | undefined,
): Promise<void> {
  if (!joined || joined === recorded) return;
  await deps.ssh.run(
    target,
    podRecordPatchScript({
      paths,
      patch: { pod: { tailscaleDeviceId: joined } },
    }),
    { log: deps.log },
  );
}

/** The public names a previous record held — what `departedHostnames` compares against. */
export function recordHostnames(
  record: AnyContainerRecord | undefined,
): string[] {
  if (!record || !isPodRecord(record)) return [];
  const out: string[] = [];
  const add = (h: string) => {
    if (!out.includes(h)) out.push(h);
  };
  for (const r of record.repos ?? [])
    if (r.kind === "container") for (const h of r.hostnames ?? []) add(h);
  // What DNS was last given, and what a run decided to remove but may not have.
  for (const h of record.pod?.dns?.published ?? []) add(h);
  for (const h of record.pod?.dns?.pendingPrune ?? []) add(h);
  return out;
}

/** The names a record owes DNS the removal of (write-ahead). */
function pendingPruneFromRecord(
  record: AnyContainerRecord | undefined,
): string[] {
  return record && isPodRecord(record)
    ? [...(record.pod?.dns?.pendingPrune ?? [])]
    : [];
}

/**
 * The `pod.dns` a provision writes BEFORE it calls DNS: what was published before, and the names
 * this plan drops (`pending`) — so a crash after the host script, or a DNS call that fails, leaves
 * the record owing their removal. Nothing is written when nothing is owed and the record never held any.
 */
function dnsForRecord(
  previous: AnyContainerRecord | undefined,
  pending: readonly string[],
): PodRecord["pod"]["dns"] | undefined {
  const held =
    previous && isPodRecord(previous) ? previous.pod?.dns : undefined;
  if (!pending.length && !held) return undefined;
  return {
    published: held?.published ?? recordHostnames(previous),
    ...(pending.length ? { pendingPrune: [...pending] } : {}),
  };
}

/** After DNS took the union: the record says so, and owes nothing (only when it said otherwise). */
async function settleDns(
  deps: Pick<ContainerDeps, "ssh" | "log">,
  target: SshTarget,
  paths: PodPaths,
  record: AnyContainerRecord | undefined,
  pending: readonly string[],
  union: readonly string[],
): Promise<void> {
  const held = record && isPodRecord(record) ? record.pod?.dns : undefined;
  if (!pending.length && !held) return;
  if (
    !pending.length &&
    !held?.pendingPrune?.length &&
    held?.published?.length === union.length &&
    union.every((n) => held.published.includes(n))
  )
    return;
  await deps.ssh.run(
    target,
    podRecordPatchScript({
      paths,
      patch: { pod: { dns: { published: [...union] } } },
      unset: [".pod.dns.pendingPrune"],
    }),
    { log: deps.log },
  );
}

// ── what the host already holds ──────────────────────────────────────────

export interface PodHostState {
  /** The record under the pod's name — v2 (a pod), v1 (a single container; provision refuses), or none. */
  record: AnyContainerRecord | undefined;
  /** `SRH_TOKEN` of each member's on-host `redis.env`, by service — reused so an unchanged member keeps its token. */
  redisTokens: Record<string, string>;
  /**
   * `ROOT_SECRET_ACCESS_KEY` of each member's on-host `s3.env`, by service —
   * the same reuse. A member provisioned before the store changed has a file written
   * under the retired store's names and matches nothing here, so its secret is
   * minted afresh: correct, because that provision also replaces the store
   * binary and the env file that exports the secret to the app.
   */
  s3Secrets: Record<string, string>;
  /** The `env.minted` values each member's on-host env file carries, by service then name — kept, never made again. */
  minted: Record<string, Record<string, string>>;
  /** The egress proxy's management key from `_egress/management.env` — minted once, then reused. */
  egressManagementKey?: string | undefined;
  /** The pod's slot in the host's ledger of proxy networks (`egressSlotScript`), when the read asked for one: a number, `full` (every slot is held) or `locked`. */
  egressSlot?: number | "full" | "locked" | undefined;
  /** How many OTHER pods hold a record on the host (`pod-count=`): what the host's admission counts. */
  podCount?: number | undefined;
  /** Free GiB on the disk that holds the pods' volumes (`disk-free-gib=`): the host's `pods.minFreeGib` is measured against it. */
  diskFreeGib?: number | undefined;
  /** The pod sleeps (`pod-asleep=`, sleep.ts): everything of it but `net` is stopped until somebody comes back. */
  asleep?: true | undefined;
  /**
   * What the host's shell made of the record when it was read (`absent` when there is none): the
   * fields a plan is made from — presence, version, phase, the ssh ledger, the started members,
   * the published names, the device, each member's names. The script that applies the plan
   * compares it again under the flock (`pod-guard`). Selection fields are not part of it: the
   * script re-reads the selection under the flock anyway.
   */
  digest: string;
}

/**
 * The shell function that digests a pod record — ONE text for the read-back and for the guard, so
 * the two can never disagree. `absent` for no file; `unreadable` when the file does not parse.
 */
const POD_DIGEST_FN = `pod_digest() {
  if [ -f "$1" ]; then
    jq -S -c '.pod as $p | {v: .v, phase: .phase, ledger: $p.sshLedger, started: $p.started, starting: $p.starting, dns: $p.dns, device: $p.tailscaleDeviceId, names: [.repos[]? | select(.kind == "container") | .hostnames]}' "$1" 2>/dev/null | sha256sum | cut -c1-16 || echo unreadable
  else
    echo absent
  fi
}`;

/**
 * The guard a script runs RIGHT AFTER taking the pod's flock: the record must still be the one the
 * engine planned from. If it is not, nothing is touched and the engine reads again.
 */
function podGuard(recordFile: string, digest: string): string {
  return `${POD_DIGEST_FN}
if [ "$(pod_digest ${shellQuote(recordFile)})" != ${shellQuote(digest)} ]; then
  echo "pod-guard=changed"
  exit 0
fi
`;
}

/** The host said the record moved: `pod-guard=changed` was the script's whole answer. */
function podGuardChanged(output: string): boolean {
  return /^pod-guard=changed$/m.test(output);
}

/**
 * The pod a cron was converging is gone: a teardown or a purge removed it between the discovery
 * and the lock. The cron never rebuilds it.
 */
export class PodGoneError extends Error {
  constructor(readonly project: string) {
    super(
      `pod ${project} is gone: a teardown or purge removed it while this run was queued — it is not rebuilt`,
    );
    this.name = "PodGoneError";
  }
}

/**
 * An unattended provision met a pod that is asleep (`sync.sleep`): nobody is there to need the new
 * files, so it is left asleep. Thrown after the owner's access was checked, so a person who left is still found.
 */
export class PodAsleepError extends Error {
  constructor(readonly project: string) {
    super(
      `pod ${project} is asleep: nothing was changed; the next sync after it wakes converges it, or its developer's own \`provision\` does`,
    );
    this.name = "PodAsleepError";
  }
}

/**
 * Read back, BEFORE rendering, what a provision must not mint anew: the
 * record (whose `selected` the host-side choice honours and whose member
 * hostnames give the DNS prune set) and each member's REST token and
 * object-store secret. Outside
 * the flock — a stale answer costs one needless recreate, never
 * correctness (the script re-reads the record under the lock).
 */
function podStateScript(
  paths: PodPaths,
  services: readonly string[],
  opts: {
    egressSlotFor?: string | undefined;
    engine?: ContainerEngineId | undefined;
    /** The `env.minted` names of each member, by service: their kept values are read from the member's env file. */
    minted?: Readonly<Record<string, readonly string[]>> | undefined;
    /** The verb needs the pod running: a sleeping one wakes before it is read. */
    wakeFor?: { project: string; verb: "sync" | "select" } | undefined;
  } = {},
): string {
  const lines = [
    `set -u`,
    ...(opts.wakeFor
      ? [wakeLine(paths, opts.wakeFor.project, opts.wakeFor.verb).trimEnd()]
      : []),
    `if [ -f ${shellQuote(paths.sleep.asleep)} ]; then echo "pod-asleep=1"; fi`,
    POD_DIGEST_FN,
    `if [ -f ${shellQuote(paths.record)} ]; then echo "pod-record-begin"; cat ${shellQuote(paths.record)}; echo; echo "pod-record-end"; fi`,
    `echo "pod-record-digest=$(pod_digest ${shellQuote(paths.record)})"`,
    `if [ -f ${shellQuote(paths.egress.managementEnv)} ]; then printf 'pod-egress-key=%s\\n' "$(sed -n 's/^${EGRESS_MANAGEMENT_KEY_ENV}=//p' ${shellQuote(paths.egress.managementEnv)} | head -1)"; fi`,
  ];
  for (const svc of services) {
    const f = shellQuote(paths.member(svc).redisEnv);
    lines.push(
      `if [ -f ${f} ]; then printf 'pod-redis-token=%s:%s\\n' ${shellQuote(svc)} "$(sed -n 's/^SRH_TOKEN=//p' ${f} | head -1)"; fi`,
    );
    const g = shellQuote(paths.member(svc).s3Env);
    lines.push(
      `if [ -f ${g} ]; then printf 'pod-s3-secret=%s:%s\\n' ${shellQuote(svc)} "$(sed -n 's/^${S3_ROOT_SECRET_KEY_ENV}=//p' ${g} | head -1)"; fi`,
    );
  }
  lines.push(
    ...mintedReadLines(
      Object.entries(opts.minted ?? {}).map(([service, names]) => ({
        service,
        envFile: paths.member(service).envFile,
        names,
      })),
    ),
  );
  if (opts.egressSlotFor)
    lines.push(egressSlotScript(paths, opts.egressSlotFor));
  // The other pods on the host (a record each; a single container counts as one):
  // what `pods.max` and `pods.memoryOvercommit` are measured against.
  const containers = paths.dir.replace(/\/[^/]+$/, "");
  lines.push(
    `n=0; for f in ${shellQuote(containers)}/*/container.json; do [ -f "$f" ] || continue; [ "$f" = ${shellQuote(paths.record)} ] && continue; n=$((n+1)); done; echo "pod-count=$n"`,
    diskFreeProbe(opts.engine),
  );
  return `${lines.join("\n")}\n`;
}

/**
 * The pod's slot in the host's ledger of proxy networks (egress.ts
 * `egressSubnetForSlot`): `<hostDir>/egress-slots/<n>` holds the project that
 * has slot `n`. Under ONE host-wide lock, a project keeps the slot it has,
 * else takes the lowest free one; two first provisions at the same moment
 * therefore never get the same network. A teardown keeps the slot (the pod's
 * volumes are kept too); a purge gives it back (`egressSlotReleaseScript`).
 * Prints `pod-egress-slot=<n>`, or `full` when every slot is held, or `locked`
 * when the lock could not be taken in a minute.
 */
export function egressSlotScript(paths: PodPaths, project: string): string {
  const q = shellQuote;
  return `mkdir -p ${q(paths.egressSlots)}
(
  if ! flock -w 60 8; then echo "pod-egress-slot=locked"; exit 0; fi
  SLOT=""
  for f in ${q(paths.egressSlots)}/[0-9]*; do
    [ -f "$f" ] || continue
    case "$f" in *.tmp) continue ;; esac
    if [ "$(cat "$f" 2>/dev/null)" = ${q(project)} ]; then SLOT="\${f##*/}"; break; fi
  done
  if [ -z "$SLOT" ]; then
    n=0
    while [ "$n" -lt ${EGRESS_SLOTS} ]; do
      if [ ! -e ${q(paths.egressSlots)}/"$n" ]; then
        printf '%s\n' ${q(project)} > ${q(paths.egressSlots)}/"$n".tmp && mv -f ${q(paths.egressSlots)}/"$n".tmp ${q(paths.egressSlots)}/"$n" && SLOT="$n"
        break
      fi
      n=$((n + 1))
    done
  fi
  echo "pod-egress-slot=\${SLOT:-full}"
) 8>${q(`${paths.egressSlots}/.lock`)}`;
}

/** A purge gives the pod's slot back, under the same lock. */
export function egressSlotReleaseScript(
  paths: PodPaths,
  project: string,
): string {
  const q = shellQuote;
  return `if [ -d ${q(paths.egressSlots)} ]; then
(
  flock -w 60 8 || exit 0
  for f in ${q(paths.egressSlots)}/[0-9]*; do
    [ -f "$f" ] || continue
    if [ "$(cat "$f" 2>/dev/null)" = ${q(project)} ]; then rm -f "$f"; echo "pod-egress-slot-released=\${f##*/}"; fi
  done
) 8>${q(`${paths.egressSlots}/.lock`)}
fi
`;
}

export function parsePodState(output: string): PodHostState {
  const state: PodHostState = {
    record: undefined,
    redisTokens: {},
    s3Secrets: {},
    minted: parseMinted(output),
    digest: /^pod-record-digest=(\S+)$/m.exec(output)?.[1] ?? "absent",
  };
  const rec = /^pod-record-begin\n([\s\S]*?)\npod-record-end$/m.exec(output);
  if (rec) {
    try {
      const j = JSON.parse(rec[1]!) as AnyContainerRecord;
      if (j && typeof j === "object" && (j.v === 1 || j.v === 2))
        state.record = j;
    } catch {
      state.record = undefined;
    }
  }
  for (const m of output.matchAll(/^pod-redis-token=([^:\n]+):(.*)$/gm)) {
    const value = unquoteEnv(m[2]!);
    if (value) state.redisTokens[m[1]!] = value;
  }
  for (const m of output.matchAll(/^pod-s3-secret=([^:\n]+):(.*)$/gm)) {
    const value = unquoteEnv(m[2]!);
    if (value) state.s3Secrets[m[1]!] = value;
  }
  const key = unquoteEnv(/^pod-egress-key=(.*)$/m.exec(output)?.[1] ?? "");
  if (/^[A-Za-z0-9_-]{16,}$/.test(key)) state.egressManagementKey = key;
  const count = /^pod-count=(\d+)$/m.exec(output)?.[1];
  if (count !== undefined) state.podCount = Number(count);
  const free = /^disk-free-gib=(\d+)$/m.exec(output)?.[1];
  if (free !== undefined) state.diskFreeGib = Number(free);
  if (/^pod-asleep=1$/m.test(output)) state.asleep = true;
  const slot = /^pod-egress-slot=(\d+|full|locked)$/m.exec(output)?.[1];
  if (slot === "full" || slot === "locked") state.egressSlot = slot;
  else if (slot !== undefined) state.egressSlot = Number(slot);
  return state;
}

/**
 * What the provision script prints last: the selection it stamped.
 */
function parsePodProvisionOutput(output: string): {
  selected: string | undefined;
  /** UNATTENDED only: what the script left running but would have restarted (`pod-stale=svc:reason[,reason]…`). */
  stale: PodStale[];
} {
  return {
    selected: /^pod-selected=(\S+)$/m.exec(output)?.[1],
    stale: (/^pod-stale=(.*)$/m.exec(output)?.[1] ?? "")
      .split(/\s+/)
      .filter((w) => w.includes(":"))
      .map((w) => {
        const i = w.indexOf(":");
        return {
          service: w.slice(0, i),
          reasons: w
            .slice(i + 1)
            .split(",")
            .filter(
              (r): r is PodStaleReason =>
                r === "files" || r === "image" || r === "compose",
            ),
        };
      })
      .filter((x) => x.reasons.length > 0),
  };
}

/** Why an unattended run left a container as it was: its files changed on the host, or the pull moved its image. */
type PodStaleReason = "files" | "image" | "compose";

/** A container (a member's service, or `net`) an unattended run reported `pod-stale=` — the developer's `provision` applies it. */
interface PodStale {
  service: string;
  reasons: PodStaleReason[];
}

// ── provision ────────────────────────────────────────────────────────────

interface PodMemberFiles {
  manifest: string;
  envFile: string;
  composeEnv: string;
  /** Only when `wantsRedisRest(manifest)`: the REST sidecar's `env_file`. */
  redisEnv?: string | undefined;
  /** Only with `services.s3`: the object store sidecars' `env_file`. */
  s3Env?: string | undefined;
  /** Only on a host with `git.tokenEnv`: the token, mounted read-only at GIT_TOKEN_PATH. */
  gitToken?: string | undefined;
  /** `routes/<svc>.yml` — pre-rendered for every member; the switch copies one. */
  routes: string;
}

export interface PodProvisionMember {
  service: string;
  slug: string;
  url: string;
  sha: string;
  container: string;
  /** The member's image as compose renders it (`image.ref ?? image.base`) — the unattended stale-image probe. */
  image: string;
  /** `<svc>-repo-data`, … — this member's own labelled volumes. */
  volumes: string[];
  paths: PodMemberPaths;
  files: PodMemberFiles;
  /** `repos[].pod.isolated`: the member runs in its own network namespace (Traefik then joins the pod's egress network). */
  isolated?: true | undefined;
}

/** What the host gets for the pod's egress proxy. */
export interface PodEgressFiles {
  plan: EgressPlan;
  /** `renderProxyConfig(plan)`. */
  config: string;
  /**
   * name → the real value (never a token): the proxy's `file` sources the
   * PROVISION writes. A connect-capable bearer is never here: `net` writes
   * its file (`factory-pod-connections`).
   */
  secrets: Record<string, string>;
  /** `renderManagementEnvFile(key)`: the proxy's `env_file`. */
  managementEnv: string;
  /** The connect-capable servers (`podEgressConnect`); empty for most pods. */
  connect: EgressConnectServer[];
  /** bearer → the host store's value (`NAME__<LOGIN>`), only where the store holds one. */
  fallbacks: Record<string, string>;
}

/** The v1 refusal: a single container under the pod's name is not a pod, and there is no migration path — it must be torn down (or purged) manually before a pod can be provisioned under this name. */
function v1RecordRefusal(project: string, fleetPath: string): string {
  return `${project} on this host is a v1 single container ($V1_URL) and ${fleetPath} is a pod fleet — nothing was changed; remove the v1 container manually (teardown/purge its old volumes if you don't need them) before provisioning the pod here`;
}

/**
 * The remote provision script for a POD. Under ONE flock (which also
 * creates the lock file `net` bind-mounts, before any compose command):
 *
 *   0. a v1 single container under the pod's name (a v1 record) REFUSES
 *      before anything is staged, so "nothing was
 *      changed" is literally true (there is no automatic migration path
 *      from a single container to a pod);
 *   1. the new compose is staged first;
 *   2. every file is written to `<file>.tmp` and compared; an EXIT trap
 *      removes every staged file (and the directories new to a v1 layout)
 *      when the script exits non-zero, so a refusal or a failed install
 *      never leaves credential-bearing `.tmp` files beside the live ones;
 *   3. a member whose manifest, env, compose.env, redis.env or s3.env CONTENT
 *      changed is collected for a per-service `--force-recreate --no-deps`
 *      — only when the plain `up` did not already recreate it (compose
 *      hashes `env_file` contents and the image id, so a rotated token or
 *      a moved float recreates on the plain `up`; a second boot would kill
 *      the first mid-clone). A moved sha ALONE changes nothing: the repo
 *      lives on the member's volume and `factory-sync` pulls it, so it is
 *      recorded and never a reason to recreate (that would recreate a
 *      developer's container mid-session on every push to the tracked
 *      branch). Files the containers hold open as bind mounts (the record,
 *      a member's manifest and env) are copied IN PLACE so the mounts
 *      follow; an install that fails is FATAL inside the helper (the
 *      staged copy is kept for the next run);
 *   4. the selection is chosen from the PREVIOUS record (`--entry`, the
 *      record's `selected`, `pod.default`, the first member) and stamped
 *      into the new one; that member's pre-rendered routes become the ONE
 *      loaded Traefik file by atomic rename;
 *   5. `compose pull`, then `compose up -d --remove-orphans` (no `--env-file`),
 *      then `up -d --force-recreate --no-deps <still-unchanged…>` — or,
 *      UNATTENDED (fleet-sync, the cron: nobody consented to a restart),
 *      `compose pull` (images refresh, nothing restarts) then `up -d
 *      --no-recreate --remove-orphans` and NO force-recreate: a member
 *      whose files changed, or whose container (net's too) runs an image
 *      the pull moved past, is reported `pod-stale=<svc>:<reasons>…` for
 *      the developer's own `provision` to apply; a stopped or added member
 *      still starts, a departed one still leaves; when
 *      the record's WORKSPACE set changed (an entry added, a ref or sha
 *      moved), `clone_workspaces` is run through ONE running member
 *      (flocked, ff-only, the 0600 credential file — no member is
 *      recreated for it); the front door re-pointed, `compose ps`, and
 *      `pod-selected=<slug>` for the runner.
 */
export function provisionPodScript(c: {
  paths: PodPaths;
  pod: Pick<PodPlan, "project" | "net">;
  fleetPath: string;
  members: PodProvisionMember[];
  files: { netEnv: string; compose: string; record: string };
  /** The digest of the record the plan was made from; the script stops, touching nothing, when the host's differs under the flock. */
  expect?: { digest: string } | undefined;
  /** Selection candidates, in order of preference; the first member is the last resort. */
  selection: { entry?: string | undefined; default?: string | undefined };
  registries: { host: string; user: string; token: string }[];
  /** The image `net` runs (`image.netImage` of the host spec; default `POD_NET_IMAGE`) — the unattended stale-image probe compares against it. */
  netImage?: string | undefined;
  /**
   * fleet-sync's mode: never recreate a running container (a member's or
   * `net`). Changed files are installed for the next boot, images pulled,
   * and what needs a restart is reported as `pod-stale=` instead.
   */
  unattended?: boolean | undefined;
  /**
   * The pod's egress proxy (`egress.proxy`, egress.ts): its rendered config
   * and the REAL value of each swapped secret. Absent: nothing of it is on
   * the host (an `_egress/` left by an earlier provision is removed).
   */
  egress?: PodEgressFiles | undefined;
  /** The machine's proxy and CA (`provisionMachineEgress`): the host-wide files, written before \`up\`. */
  machine?: ProvisionMachineEgress | undefined;
}): string {
  const { paths, pod, files } = c;
  const project = pod.project;
  const compose = podComposeCmd(paths, project);
  const q = shellQuote;
  const parts: string[] = [
    lockPreamble(paths, "provision"),
    // Everything a pod's containers bind-mount is under the pod's directory, the switch's
    // route directory and the lock file (pod/build.ts `buildPodModel`).
    usernsHelper(paths, {
      tree: [paths.dir],
      entries: [paths.dynamicDir, paths.lock],
    }),
  ];
  // The record this plan was made from must still be the host's.
  if (c.expect) parts.push(podGuard(paths.record, c.expect.digest));

  // What a v1 single container under the pod's name looks like on the host: a v1 record.
  const v1Detect = `V1_SRC=""; V1_URL=""; V1_SLUG=""
if [ -f ${q(paths.record)} ] && [ "$(jq -r '.v // 1' ${q(paths.record)} 2>/dev/null || echo 1)" != 2 ]; then V1_SRC=${q(paths.record)}; fi
if [ -n "$V1_SRC" ]; then
  V1_URL=$(jq -r '.repo.url // ""' "$V1_SRC" 2>/dev/null || true)
  V1_SLUG=$(jq -r '.repo.slug // ""' "$V1_SRC" 2>/dev/null || true)
`;
  // 0. the refusal — BEFORE anything is staged, so nothing is changed.
  parts.push(`${v1Detect}  echo "::error::${v1RecordRefusal(dq(project), dq(c.fleetPath))}" >&2
  exit 1
fi
`);

  // Every staged path, known at render time: the EXIT trap removes them all
  // when the script exits non-zero (a refusal, a failed install, `set -e`),
  // and the directories that are new to a v1 layout go with them (rmdir:
  // a live member dir is never empty, so it stays).
  const staged = [
    `${paths.compose}.tmp`,
    `${paths.netEnv}.tmp`,
    `${paths.record}.tmp`,
    `${paths.record}.tmp.sel`,
    ...c.members.flatMap((m) => [
      `${m.paths.envFile}.tmp`,
      `${m.paths.composeEnv}.tmp`,
      ...(m.files.redisEnv !== undefined ? [`${m.paths.redisEnv}.tmp`] : []),
      ...(m.files.s3Env !== undefined ? [`${m.paths.s3Env}.tmp`] : []),
      ...(m.files.gitToken !== undefined ? [`${m.paths.gitToken}.tmp`] : []),
      `${m.paths.manifest}.tmp`,
      `${m.paths.routes}.tmp`,
    ]),
    ...(c.egress
      ? [
          `${paths.egress.config}.tmp`,
          `${paths.egress.managementEnv}.tmp`,
          `${paths.egress.connectMap}.tmp`,
          ...Object.keys(c.egress.secrets).map(
            (n) => `${paths.egress.secret(n)}.tmp`,
          ),
          ...Object.keys(c.egress.fallbacks).map(
            (n) => `${paths.egress.fallback(n)}.tmp`,
          ),
        ]
      : []),
  ];
  parts.push(`unstage() { rm -f ${staged.map(q).join(" ")}; rmdir ${c.members.map((m) => q(m.paths.dir)).join(" ")} ${q(paths.routesDir)} 2>/dev/null || true; }
trap 'rc=$?; [ "$rc" -eq 0 ] || unstage' EXIT
umask 022
mkdir -p ${q(paths.routesDir)} ${c.members.map((m) => q(m.paths.dir)).join(" ")}
`);
  // 1. the new compose, staged first.
  parts.push(heredoc(`${paths.compose}.tmp`, files.compose, "0644"));

  // 2. every other file, staged (`.tmp`).
  parts.push(`umask 077\n`);
  parts.push(heredoc(`${paths.netEnv}.tmp`, files.netEnv, "0600"));
  for (const m of c.members) {
    parts.push(heredoc(`${m.paths.envFile}.tmp`, m.files.envFile, "0600"));
    parts.push(
      heredoc(`${m.paths.composeEnv}.tmp`, m.files.composeEnv, "0600"),
    );
    if (m.files.redisEnv !== undefined)
      parts.push(heredoc(`${m.paths.redisEnv}.tmp`, m.files.redisEnv, "0600"));
    if (m.files.s3Env !== undefined)
      parts.push(heredoc(`${m.paths.s3Env}.tmp`, m.files.s3Env, "0600"));
    if (m.files.gitToken !== undefined)
      parts.push(heredoc(`${m.paths.gitToken}.tmp`, m.files.gitToken, "0600"));
  }
  if (c.egress) {
    // The proxy's directory is 0700 (umask 077); the CA is made once, here,
    // under the flock; each real secret is its own 0400 file, written
    // byte-exact (iron-proxy's `file` source does not trim) and never on argv.
    parts.push(
      `mkdir -p ${q(paths.egress.secretsDir)} ${q(paths.egress.fallbackDir)}\n`,
    );
    parts.push(generateCaScript(paths.egress, project, q));
    parts.push(heredoc(`${paths.egress.config}.tmp`, c.egress.config, "0400"));
    parts.push(
      heredoc(
        `${paths.egress.managementEnv}.tmp`,
        c.egress.managementEnv,
        "0600",
      ),
    );
    parts.push(
      heredoc(
        `${paths.egress.connectMap}.tmp`,
        renderConnectMap(c.egress.connect),
        "0600",
      ),
    );
    for (const [name, value] of Object.entries(c.egress.secrets))
      parts.push(
        `printf '%s' ${q(value)} > ${q(`${paths.egress.secret(name)}.tmp`)}\nchmod 0400 ${q(`${paths.egress.secret(name)}.tmp`)}\n`,
      );
    // A connect-capable bearer's host-store value is the FALLBACK net uses
    // while nothing is connected; its live file under secrets/ is net's.
    for (const [name, value] of Object.entries(c.egress.fallbacks))
      parts.push(
        `printf '%s' ${q(value)} > ${q(`${paths.egress.fallback(name)}.tmp`)}\nchmod 0400 ${q(`${paths.egress.fallback(name)}.tmp`)}\n`,
      );
  }
  parts.push(`umask 022\n`);
  for (const m of c.members) {
    parts.push(heredoc(`${m.paths.manifest}.tmp`, m.files.manifest, "0644"));
    parts.push(heredoc(`${m.paths.routes}.tmp`, m.files.routes, "0644"));
  }
  parts.push(heredoc(`${paths.record}.tmp`, files.record, "0644"));
  parts.push(machineEgressScript(c.machine));

  // The registry logins.
  for (const r of c.registries) {
    // Token over stdin, never on the command line (readable in `ps`).
    parts.push(
      `printf '%s' ${q(r.token)} | docker login ${q(r.host)} -u ${q(r.user)} --password-stdin >/dev/null\n`,
    );
  }

  // 3. the selection, inside the flock, from the previous record.
  const cands = [
    c.selection.entry ? q(c.selection.entry) : "''",
    '"$PREV_SEL"',
    c.selection.default ? q(c.selection.default) : "''",
    q(c.members[0]?.slug ?? ""),
  ].join(" ");
  parts.push(`PREV_SEL=""; PREV_AT=""
if [ -f ${q(paths.record)} ]; then
  PREV_SEL=$(jq -r '.selected // .repo.slug // ""' ${q(paths.record)} 2>/dev/null || true)
  PREV_AT=$(jq -r '.selectedAt // ""' ${q(paths.record)} 2>/dev/null || true)
fi
SEL=""
for cand in ${cands}; do
  [ -n "$cand" ] || continue
  if jq -e --arg s "$cand" '[.repos[] | select(.kind == "container") | .slug] | index($s) != null' ${q(`${paths.record}.tmp`)} >/dev/null; then SEL="$cand"; break; fi
done
[ -n "$SEL" ] || { echo "::error::pod ${dq(project)}: no container member to select" >&2; exit 1; }
AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if [ "$SEL" = "$PREV_SEL" ] && [ -n "$PREV_AT" ]; then AT="$PREV_AT"; fi
jq --arg s "$SEL" --arg at "$AT" '(.repos[] | select(.kind == "container" and .slug == $s)) as $m | .selected = $s | .selectedAt = $at | .repo = {url: $m.url, slug: $m.slug, name: $m.name} | .pod.frontDoor.target = $m.sshPort' ${q(`${paths.record}.tmp`)} > ${q(`${paths.record}.tmp.sel`)}
mv -f ${q(`${paths.record}.tmp.sel`)} ${q(`${paths.record}.tmp`)}
SEL_SVC=$(jq -r --arg s "$SEL" '.repos[] | select(.kind == "container" and .slug == $s) | .service' ${q(`${paths.record}.tmp`)})
SEL_PORT=$(jq -r --arg s "$SEL" '.repos[] | select(.kind == "container" and .slug == $s) | .sshPort' ${q(`${paths.record}.tmp`)})
echo "selection: $SEL ($SEL_SVC, ssh :$SEL_PORT; previous '$PREV_SEL')"
`);

  // 4. install (change-gated), collect the changed members.
  parts.push(`# install_mv FILE: rename the staged file over the live one; 0 = an EXISTING file changed.
# A failed rename/copy is FATAL here (an \`exit\` holds where \`set -e\` is off inside && / ||):
# the live file is never left half-written under a running member, the staged copy is kept.
install_mv() {
  if [ -f "$1" ]; then
    if cmp -s "$1.tmp" "$1"; then rm -f "$1.tmp"; return 1; fi
    mv -f "$1.tmp" "$1" || { echo "::error::could not install $1 (staged copy kept at $1.tmp)" >&2; exit 1; }; return 0
  fi
  mv -f "$1.tmp" "$1" || { echo "::error::could not install $1" >&2; exit 1; }; return 1
}
# install_cp FILE: copy the staged file IN PLACE — a file the containers bind-mount keeps its inode.
install_cp() {
  if [ -f "$1" ]; then
    if cmp -s "$1.tmp" "$1"; then rm -f "$1.tmp"; return 1; fi
    { cat "$1.tmp" > "$1" && chmod --reference="$1.tmp" "$1"; } || { echo "::error::could not install $1 in place (staged copy kept at $1.tmp)" >&2; exit 1; }
    rm -f "$1.tmp"; return 0
  fi
  mv -f "$1.tmp" "$1" || { echo "::error::could not install $1" >&2; exit 1; }; return 1
}
# The record's WORKSPACE set (an entry added or removed, a ref or sha moved): the
# clones live on the shared volume, so no member file changes for it — the
# clones are synced through a running member after \`up\` instead.
ws_set() { jq -c '[.repos[]? | select(.kind == "workspace") | {slug, path, fleet}] | sort_by(.slug)' "$1" 2>/dev/null || echo '[]'; }
WS_CHANGED=0
if [ -f ${q(paths.record)} ] && [ "$(ws_set ${q(paths.record)})" != "$(ws_set ${q(`${paths.record}.tmp`)})" ]; then WS_CHANGED=1; echo "workspace set changed: the clones are synced after up"; fi
CHANGED=""; BEFORE=""
`);
  for (const m of c.members) {
    parts.push(`M=0
install_cp ${q(m.paths.manifest)} && M=1
install_cp ${q(m.paths.envFile)} && M=1
install_mv ${q(m.paths.composeEnv)} && M=1
${
  m.files.redisEnv !== undefined
    ? `install_mv ${q(m.paths.redisEnv)} && M=1`
    : `if [ -f ${q(m.paths.redisEnv)} ]; then rm -f ${q(m.paths.redisEnv)}; M=1; fi`
}
${
  m.files.s3Env !== undefined
    ? `install_mv ${q(m.paths.s3Env)} && M=1`
    : `if [ -f ${q(m.paths.s3Env)} ]; then rm -f ${q(m.paths.s3Env)}; M=1; fi`
}
${
  m.files.gitToken !== undefined
    ? `install_mv ${q(m.paths.gitToken)} && M=1`
    : `if [ -f ${q(m.paths.gitToken)} ]; then rm -f ${q(m.paths.gitToken)}; M=1; fi`
}
install_mv ${q(m.paths.routes)} || true
if [ "$M" = 1 ] && ID=$(docker container inspect -f '{{.Id}}' ${q(m.container)} 2>/dev/null); then CHANGED="$CHANGED ${m.service}"; BEFORE="$BEFORE ${m.service}=$ID"; fi
`);
  }
  if (c.egress) {
    const names = Object.keys(c.egress.secrets);
    const bearers = c.egress.connect.map((x) => x.bearer);
    const keep = [...names, ...bearers];
    const fallbacks = Object.keys(c.egress.fallbacks);
    parts.push(`# The egress proxy: a changed config, key or provision-written value recreates it (the proxy
# caches a read value for good). A connect-capable bearer's file is net's (factory-pod-connections,
# a reload — never a restart) and is kept here.
E=0
install_mv ${q(paths.egress.config)} && E=1
install_mv ${q(paths.egress.managementEnv)} && E=1
${names.map((n) => `install_mv ${q(paths.egress.secret(n))} && E=1`).join("\n")}
for f in ${q(paths.egress.secretsDir)}/*; do
  [ -e "$f" ] || continue
  case "$(basename "$f")" in ${keep.length ? `${keep.map(q).join("|")}) ;;` : ""} *) rm -f "$f"; E=1;; esac
done
install_mv ${q(paths.egress.connectMap)} || true
${fallbacks.map((n) => `install_mv ${q(paths.egress.fallback(n))} || true`).join("\n")}
for f in ${q(paths.egress.fallbackDir)}/*; do
  [ -e "$f" ] || continue
  case "$(basename "$f")" in ${fallbacks.length ? `${fallbacks.map(q).join("|")}) ;;` : ""} *) rm -f "$f";; esac
done
if [ "$E" = 1 ] && ID=$(docker container inspect -f '{{.Id}}' ${q(`${project}-${EGRESS_SERVICE}-1`)} 2>/dev/null); then CHANGED="$CHANGED ${EGRESS_SERVICE}"; BEFORE="$BEFORE ${EGRESS_SERVICE}=$ID"; fi
`);
  }
  parts.push(`# The selected member's pre-rendered routes are the ONE loaded file: atomic rename in the
# watched directory. Installed BEFORE the record: the record's \`selected\` is the commit
# point of a selection, so a provision that dies between the two leaves the apex a step ahead of
# the record, which the \`net\` container puts back, at its next boot, to what
# the record says, instead of a record naming a member whose routes were never loaded.
cp ${q(paths.routesDir)}/"$SEL_SVC".yml ${q(paths.routesTmp)} && mv -f ${q(paths.routesTmp)} ${q(paths.routes)}
install_cp ${q(paths.record)} || true
# The compose file itself (a mount, a sidecar, an image ref): a change here is
# what a developer's up applies to EVERY member — and what the unattended run
# must report rather than apply (a sibling mount is a compose-only change).
COMPOSE_CHANGED=0
install_mv ${q(paths.compose)} && COMPOSE_CHANGED=1 || true
install_mv ${q(paths.netEnv)} || true
`);
  // The workspace clones AND the shared root's tool-server file (an added or
  // removed entry refreshes both without a reboot).
  // Every file the containers mount is in place: they get it before anything starts.
  parts.push(usernsOwnCall(paths));
  const wsExec = `FACTORY_ENTRYPOINT_SOURCED=1 . /opt/factory/entrypoint.sh; factory_read_config; ensure_repo_user; write_git_credentials; clone_workspaces; setup_workspaces_root`;
  if (c.unattended) {
    // The cron's mode: a developer consented to no
    // restart. Images are pulled (a pull restarts nothing), a stopped or
    // added member starts, a departed one leaves; a member whose files
    // changed, or any container running an image the pull moved past, is
    // REPORTED — its developer's own `provision` recreates it.
    const services = [
      {
        service: POD_NET_SERVICE,
        container: pod.net,
        image: c.netImage ?? POD_NET_IMAGE,
      },
      ...(c.egress
        ? [
            {
              service: EGRESS_SERVICE,
              container: `${project}-${EGRESS_SERVICE}-1`,
              image: c.egress.plan.image,
            },
          ]
        : []),
      ...c.members.map((m) => ({
        service: m.service,
        container: m.container,
        image: m.image,
      })),
    ];
    parts.push(`# UNATTENDED: images refreshed (nothing restarts), then up WITHOUT recreating any running container —
# net first (members wait for it healthy), a stopped or added member starts; --remove-orphans drops a departed member's container (volumes stay).
${compose} pull --quiet || echo "::warning::image pull failed — the running images stand; the next run retries"
${releaseLine(paths, project)}${compose} up -d --no-recreate --remove-orphans
# What a developer's provision would restart: a member whose files changed (its container id
# unchanged, so the plain up left it), and any container whose image the pull moved past.
STALE=""
stale_add() { case " $STALE " in *" $1:"*) STALE=$(printf '%s' "$STALE" | sed "s/ $1:[^ ]*/&,$2/");; *) STALE="$STALE $1:$2";; esac; }
for s in $CHANGED; do
  id=$(docker container inspect -f '{{.Id}}' ${q(project)}-"$s"-1 2>/dev/null || true)
  case " $BEFORE " in *" $s=$id "*) stale_add "$s" files;; esac
done
# A changed compose file is every running container's business (a mount or a
# sidecar changes what a recreate would give it).
if [ "$COMPOSE_CHANGED" = 1 ]; then
  for s in ${services.map((x) => q(x.service)).join(" ")}; do
    docker container inspect -f '{{.Id}}' ${q(project)}-"$s"-1 >/dev/null 2>&1 && stale_add "$s" compose
  done
fi
image_moved() { have=$(docker container inspect -f '{{.Image}}' "$1" 2>/dev/null) || return 1; want=$(docker image inspect -f '{{.Id}}' "$2" 2>/dev/null) || return 1; [ "$have" != "$want" ]; }
${services
  .map(
    (x) =>
      `image_moved ${q(x.container)} ${q(x.image)} && stale_add ${q(x.service)} image`,
  )
  .join("\n")}
if [ -n "$STALE" ]; then
  echo "stale (not restarted — the developer's provision applies it):$STALE"
  echo "pod-stale=$(printf '%s' "$STALE" | sed 's/^ //')"
fi
`);
  } else {
    parts.push(`# net first (members wait for it healthy), every member; --remove-orphans drops a departed member's container (volumes stay).
${compose} pull --quiet
${releaseLine(paths, project)}${compose} up -d --remove-orphans
# The image this pull replaced is dangling now; it stays on the root disk
# otherwise (a full disk breaks the host's gateway).
docker image prune -f >/dev/null 2>&1 || true
# Members whose files changed are recreated alone — unless the plain up already did
# (compose hashes env_file contents and the image id: a new container id means one boot,
# not two). --no-deps keeps net — and every other member's namespace — as it is.
STILL=""
for s in $CHANGED; do
  id=$(docker container inspect -f '{{.Id}}' ${q(project)}-"$s"-1 2>/dev/null || true)
  case " $BEFORE " in *" $s=$id "*) STILL="$STILL $s";; esac
done
if [ -n "$STILL" ]; then
  echo "recreating changed member(s):$STILL"
  ${compose} up -d --force-recreate --no-deps $STILL
fi
`);
  }
  parts.push(
    traefikJoinScript(
      project,
      // An isolated member answers on the pod's egress network (its own
      // namespace's only network), so Traefik is its one other endpoint there.
      c.members.some((m) => m.isolated) ? [egressNetworkName(project)] : [],
    ),
  );
  if (!c.egress)
    // The proxy is off: its CA key and secrets are not left on the host (the
    // up above removed the container as an orphan).
    parts.push(`rm -rf ${q(paths.egress.dir)}\n`);
  else if (c.egress.connect.length) {
    // The connected values: ONE code path, net's own (the loop it runs for
    // the life of the pod does the same thing on every change). It reads the
    // developer's connections with the pod's broker capability, writes each
    // bearer's file (the connection, else the fallback, else none) and asks
    // the proxy to reload when a file changed. No value crosses this script.
    // A net that cannot run it (an image from before it existed, a stopped
    // container): the host fills a MISSING file from the fallback, which the
    // proxy reads within its 5 s failure_ttl — nothing else.
    const fills = c.egress.connect
      .map(
        ({ bearer }) =>
          `  if [ ! -e ${q(paths.egress.secret(bearer))} ] && [ -s ${q(paths.egress.fallback(bearer))} ]; then cp ${q(paths.egress.fallback(bearer))} ${q(`${paths.egress.secret(bearer)}.tmp`)} && chmod 0400 ${q(`${paths.egress.secret(bearer)}.tmp`)} && mv -f ${q(`${paths.egress.secret(bearer)}.tmp`)} ${q(paths.egress.secret(bearer))} && echo "connections: ${dq(bearer)} fallback (filled by the host)"; fi`,
      )
      .join("\n");
    parts.push(`# Connected values (agents.http[].connect): net applies them; the proxy reloads, nothing restarts.
CONN_RC=0
docker exec ${q(pod.net)} factory-pod-connections --once || CONN_RC=$?
case "$CONN_RC" in
  0) ;;
  1) echo "::warning::connections: the gateway could not be read; the host store's value stands where nothing was connected (net keeps retrying)" ;;
  3) echo "::warning::connections: the egress proxy did not take the reload; a connect still lands within 5s, a disconnect waits for the next reload" ;;
  *) echo "::warning::connections: ${dq(pod.net)} could not run factory-pod-connections (exit $CONN_RC); the host store's value is filled in where none is on the host"
${fills}
${usernsOwnCall(paths) ? "     userns_own\n" : ""}     ;;
esac
`);
  }
  parts.push(`# A changed workspace set: clone_workspaces (flocked, ff-only, the member's 0600 credential
# file — the token never in argv) through ONE running member; every member sees the volume.
if [ "$WS_CHANGED" = 1 ]; then
  WS_DONE=0
  for c in ${c.members.map((m) => q(m.container)).join(" ")}; do
    [ "$(docker container inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ] || continue
    if docker exec "$c" bash -c ${q(wsExec)}; then WS_DONE=1; echo "workspaces: synced through $c"; break; fi
  done
  [ "$WS_DONE" = 1 ] || echo "::warning::workspaces: no running member could sync the clones — the next member start or sync does"
fi
docker exec ${q(pod.net)} factory-pod-front "$SEL_PORT" >/dev/null 2>&1 || echo "::warning::front door: factory-pod-front $SEL_PORT in ${dq(pod.net)} failed — verify decides"
${compose} ps
echo "pod-selected=$SEL"
`);
  return parts.join("");
}

export interface PodProvisionResult {
  pod: PodPlan;
  members: PodMember[];
  verify: PodVerifyResult;
  summary: string;
  concurrencyKey: string;
  /** UNATTENDED runs only: the containers left running that a developer's `provision` would restart. */
  stale?: PodStale[] | undefined;
  /** The record the host held under the flock this run applied its plan against (absent for a first provision): what a departed member or a departed selection is measured from. */
  previous: AnyContainerRecord | undefined;
}

/** The broker must cover every authorized repository the pod clones. */
function podBrokerRepos(pod: PodPlan): string[] {
  return [
    ...pod.members.map((member) => member.url),
    ...pod.workspaces.map((workspace) => workspace.url),
  ];
}

/** How `provisionPod` is driven beyond the input: fleet-sync's unattended mode. */
export interface PodProvisionOptions {
  /** Never recreate a running container; report `stale` instead (the cron's mode). */
  unattended?: boolean | undefined;
  /** A select starting an on-demand member: the intent the record is written with (pod-member-start-lifecycle.ts). */
  start?: PodStartingIntent | undefined;
  /** A checkpoint to start one member from (`--from-checkpoint`): its image and volumes go in first. */
  checkpoint?: CheckpointRestore | undefined;
}

/**
 * Check the pod's signed-in identity and repository write access without
 * reconciling the pod on the host. `openPod` reads stack state and membership;
 * the broker probe is a read-only gateway request, and this path never runs SSH.
 */
export async function checkPodBrokerAccess(
  input: PodInput,
  deps: ContainerDeps,
): Promise<{ pod: PodPlan; login: string; repos: string[] }> {
  assertNotOffboarding(input, "access-check");
  const ctx = await openPod(input, deps, { verb: "provision" });
  const member = ctx.members[0];
  if (!member)
    throw new Error("access-check found no authorised container member");
  const broker = await brokerFor(
    ctx.input.spec,
    ctx.secrets,
    brokerPerson(member.identity.login, deps),
    podBrokerRepos(ctx.pod),
    deps.fetch,
  );
  if (!broker)
    throw new Error(
      "this pod has no configured gateway broker; repository access was not checked",
    );
  return {
    pod: ctx.pod,
    login: member.identity.login,
    repos: broker.repos.split(","),
  };
}

/** `net`'s image as the pod runs it: `<ref>@<digest>` once the host has checked its signature. */
async function signedNetImage(
  spec: HostSpec,
  secrets: Record<string, string>,
  user: string,
  run: { ssh: SshRunner; target: SshTarget; log: (line: string) => void },
): Promise<string> {
  const ref = hostNetImage(spec);
  const tokenFrom = spec.image?.pull?.tokenFrom;
  const login = tokenFrom
    ? { host: registryHost(ref), user, token: secrets[secretName(tokenFrom)]! }
    : undefined;
  const pinned = await resolveSignedImages(spec, [ref], run, login);
  return pinned.get(ref)!;
}

/**
 * The engine's own image a member or a single container runs: its `image.base` when it runs that
 * directly (no `image.ref`). A repo's own `image.ref` is built by that repo's own pipeline, which the
 * host's signer (`image.signedBy`, the HQ's image pipeline) does not sign, so it is not checked here.
 */
function engineImageOf(manifest: ResolvedManifest): string | undefined {
  return manifest.image.ref === undefined ? manifest.image.base : undefined;
}

/**
 * Each of `manifests`' engine images (`engineImageOf`), pulled and its signature checked on the host,
 * as `<ref>@<digest>` (an image built on the machine as it is). A refusal rejects before anything of
 * the caller's is written. One check per registry login: an image whose pull token differs is
 * checked with its own.
 */
async function signedEngineImages(
  spec: HostSpec,
  secrets: Record<string, string>,
  user: string,
  manifests: readonly ResolvedManifest[],
  opts: { member: boolean },
  run: { ssh: SshRunner; target: SshTarget; log: (line: string) => void },
  known: ReadonlyMap<string, string> = new Map(),
): Promise<Map<string, string>> {
  const groups = new Map<string, { tokenFrom?: string; refs: Set<string> }>();
  for (const manifest of manifests) {
    const ref = engineImageOf(manifest);
    if (ref === undefined || known.has(ref)) continue;
    const tokenFrom = pullTokenRef(manifest, spec, ref, opts);
    const key = `${registryHost(ref)}\n${tokenFrom ?? ""}`;
    const group = groups.get(key) ?? {
      ...(tokenFrom !== undefined ? { tokenFrom } : {}),
      refs: new Set<string>(),
    };
    group.refs.add(ref);
    groups.set(key, group);
  }
  const out = new Map(known);
  for (const group of groups.values()) {
    const refs = [...group.refs];
    const login = group.tokenFrom
      ? {
          host: registryHost(refs[0]!),
          user,
          token: secrets[secretName(group.tokenFrom)]!,
        }
      : undefined;
    for (const [ref, pinned] of await resolveSignedImages(
      spec,
      refs,
      run,
      login,
    ))
      out.set(ref, pinned);
  }
  return out;
}

export async function provisionPod(
  input: PodInput,
  deps: ContainerDeps,
  options: PodProvisionOptions = {},
): Promise<PodProvisionResult> {
  const track = newRestoreTrack();
  try {
    const result = await provisionPodOn(input, deps, options, track);
    restoreAdvance(track, "provision_ok");
    return result;
  } catch (error) {
    if (options.checkpoint)
      await takeBackRestore(track, deps, options.checkpoint.meta.id);
    throw error;
  }
}

async function provisionPodOn(
  input: PodInput,
  deps: ContainerDeps,
  options: PodProvisionOptions,
  track: RestoreTrack,
): Promise<PodProvisionResult> {
  assertNotOffboarding(input, "provision");
  const ctx = await openPod(input, deps, { verb: "provision" });
  const { paths, secrets, target } = ctx;
  const { spec } = input;
  let { pod, members } = ctx;
  // The members' git credential on a host with no gateway (git-token.ts): read first, so a missing
  // one changes nothing. One person's pod: every member holds the same token.
  const gitToken = podGitToken(spec, deps.env);

  // No public hostname without the sign-in gate (validate refuses it too;
  // this is the same rule for a caller that provisions without validating),
  // before anything on the host changes.
  const ungated = members.flatMap((m) =>
    ungatedPorts(m.manifest, spec).map((p) => `${m.plan.slug}:${p}`),
  );
  if (ungated.length) throw new Error(ungatedPortsMessage(spec.id, ungated));

  // A checkpoint's member: its image and volumes are on the host before compose creates it. The
  // member must be one this provision runs (a member the person may not hold was dropped above).
  const restored = options.checkpoint;
  if (restored) {
    if (!members.some((m) => m.plan.service === restored.subject.service))
      throw new Error(
        `pod ${pod.project}: checkpoint ${restored.meta.id} is of ${restored.subject.repo.slug ?? restored.subject.repo.name}, which is not a member this provision runs; nothing was changed`,
      );
    const member = members.find(
      (m) => m.plan.service === restored.subject.service,
    )!;
    const ref = member.manifest.image.ref ?? member.manifest.image.base;
    const pullRef = pullTokenRef(member.manifest, spec, ref, { member: true });
    const registry: Registry | undefined = pullRef
      ? {
          host: registryHost(ref),
          user: member.identity.login,
          token: secrets[secretName(pullRef)]!,
        }
      : undefined;
    const { made } = await restoreCheckpoint(
      spec,
      deps,
      target,
      restored,
      registry,
    );
    restoreAdvance(track, made ? "restore_made" : "restore_reused");
    if (made) track.discard = () => discardRestore(deps, target, restored);
  }
  // A member started from a checkpoint keeps that image: this provision's restore, else the one its
  // container runs (a provision for any other reason, or the unattended sync, never recreates it
  // from the repository's image).
  const running = await runningCheckpointImages(
    deps,
    target,
    ctx.planned.kept.map((m) => m.plan.container),
  );
  for (const [container, image] of running)
    deps.log(
      `provision: ${container} runs ${image}, the image of a checkpoint; it keeps it (tear the container down to go back to the repository's image)`,
    );
  const imageOf = (m: PodMember) =>
    restored && m.plan.service === restored.subject.service
      ? restored.image
      : (running.get(m.plan.container) ??
        (engineImageOf(m.manifest) !== undefined
          ? pinnedMemberImages.get(engineImageOf(m.manifest)!)!
          : m.manifest.image.ref!));

  // The pod's record is read where it is applied: what is planned from
  // a read is installed only if, under the host's flock, the record still is
  // that one (`pod-guard`); a record that moved is read again and the plan is
  // made again, a bounded number of times.
  let state: PodHostState = parsePodState("");
  let out = "";
  let pendingNames: string[] = [];
  // Each member image the host has checked, by the ref it was asked for (`signedEngineImages`).
  let pinnedMemberImages: ReadonlyMap<string, string> = new Map();
  // An isolated member's sshd address on the pod's egress network (`pod.isolated`), for the card.
  const isolatedAddresses = new Map<string, string>();
  const verifyMembers: { plan: PodMemberPlan; manifest: ResolvedManifest }[] =
    [];
  // The members' cache volumes (container/cache.ts): each lockfile read once per run at the
  // commit the member runs, the host's architecture probed once, only when a member keeps one.
  let cacheArch: ReturnType<typeof parseArch> | undefined;
  const cacheMemo = new Map<string, Promise<CacheVolume[]>>();
  const cachesOf = (
    m: (typeof ctx.members)[number],
  ): Promise<CacheVolume[]> => {
    if (!m.manifest.cache?.length) return Promise.resolve([]);
    let hit = cacheMemo.get(m.plan.slug);
    if (!hit) {
      hit = (async () => {
        cacheArch ??= parseArch(await deps.ssh.run(target, ARCH_PROBE));
        return memberCacheVolumes(m.manifest.cache, m.fleet, cacheArch, deps);
      })();
      cacheMemo.set(m.plan.slug, hit);
    }
    return hit;
  };
  // `net`'s image, pulled and its signature checked on the host before anything is planned: the
  // compose file names it by the digest that was checked (host/signed-images.ts). One built on the
  // machine is run as it is.
  const netImage = await signedNetImage(spec, secrets, input.user, {
    ssh: deps.ssh,
    target,
    log: deps.log,
  });
  let loop = podRecordReadStart();
  for (;;) {
    verifyMembers.length = 0;
    // What the host holds: the previous record and the members' REST tokens.
    state = parsePodState(
      await deps.ssh.run(
        target,
        podStateScript(
          paths,
          ctx.planned.kept.map((m) => m.plan.service),
          // The proxy's network is the host's to give: asked for in the same
          // read, only by a pod that runs a proxy.
          {
            egressSlotFor: podWantsEgress(
              ctx.planned.kept.map((m) => m.manifest),
            )
              ? pod.project
              : undefined,
            engine: target.containerEngine,
            minted: Object.fromEntries(
              ctx.planned.kept
                .filter((m) => m.manifest.env.minted.length > 0)
                .map((m) => [m.plan.service, m.manifest.env.minted]),
            ),
          },
        ),
      ),
    );
    if (state.record)
      deps.log(
        `pod ${pod.project}: the host holds a v${state.record.v} record${isPodRecord(state.record) ? ` (selected ${state.record.selected})` : ` (v1 container ${state.record.repo.url})`}`,
      );
    // The pod's state decides whether this verb is legal (pod-lifecycle.ts). A
    // v1 container under the pod's name is refused by the script, under the
    // flock, before anything is staged; the cron and a select that starts an
    // on-demand member need a pod that exists.
    const hostState = podStateOf(state);
    if (hostState === "tearing-down")
      assertPodVerb(hostState, "provision", pod.project);
    if (options.unattended && hostState === "absent")
      throw new PodGoneError(pod.project);
    if (options.unattended && !options.start && state.asleep)
      throw new PodAsleepError(pod.project);
    // A start a run left in the record (pod-member-start-lifecycle.ts) is finished before this
    // plan is made: verified and promoted, or reverted. The cron runs beside a developer's
    // select, so it leaves a start younger than any run could be alone and carries its intent.
    const leftover = startingFromRecord(state.record);
    loop = podRecordReadNext(loop, "read", {
      leftoverPending:
        leftover !== undefined &&
        (!options.unattended || podStartAbandoned(leftover, deps.now())),
    });
    if (loop.state === "finishing-leftover") {
      await finishLeftoverStart(ctx, state.record, deps, "provision");
      loop = podRecordReadNext(loop, "leftover_finished");
      continue;
    }
    // A NEW pod is admitted against what the host says it holds (`pods` in the
    // host spec) before anything is written; an existing pod never is refused.
    if (hostState === "absent" && state.podCount !== undefined) {
      const kept = ctx.planned.kept;
      const refusal = admitNewPod(
        spec,
        {
          members: kept.length,
          memberMemory: pod.limits.memory,
          memberCpus: pod.limits.cpus,
          fixedMib: podFixedMemoryMib(
            kept.map((m) => m.manifest),
            podWantsEgress(kept.map((m) => m.manifest)),
          ),
        },
        state.podCount,
        state.diskFreeGib,
      );
      if (refusal) throw new Error(`pod ${pod.project}: ${refusal}`);
    }
    // What only the host knows — the ssh-port ledger its record holds and the
    // on-demand members already started — decides the ports and the running
    // set: plan again with them (a pod with no record keeps the plan it has).
    ({ pod, members } = replanForHost(ctx, state.record, deps));
    // The engine's image each member runs (its `image.base`, run directly) is pulled and its signature
    // checked on the host, as `net`'s is: the compose names it by the digest that was checked. A
    // member's own `image.ref` is its repo's own build and is not checked. Before anything is written.
    pinnedMemberImages = await signedEngineImages(
      spec,
      secrets,
      input.user,
      members.map((m) => m.manifest),
      { member: true },
      { ssh: deps.ssh, target, log: deps.log },
      pinnedMemberImages,
    );
    // The runtime is PROBED once (never assumed); a pod member never gets one
    // (chooseRuntime warns), so the probe only feeds the warning.
    const runtimes = await deps.ssh.run(target, RUNTIME_PROBE);

    // The pod's broker capability (gateway): what the members' git credential
    // helpers hold, and — read right here, before the proxy's files are
    // assembled — the key to the developer's own CONNECTIONS.
    const podPerson = brokerPerson(members[0]!.identity.login, deps);
    const broker = await brokerFor(
      spec,
      secrets,
      podPerson,
      podBrokerRepos(pod),
      deps.fetch,
    );

    // The pod's egress proxy (on unless every member opts out): it holds the
    // REAL values, so a secret it swaps that did not resolve is an error here,
    // not an empty file on the host.
    const wantsEgress = podWantsEgress(members.map((m) => m.manifest));
    // The machine's proxy and CA: the pod's proxy chains to them, or, with none, the members.
    const machine = provisionMachineEgress(spec, deps.env);
    if (wantsEgress && typeof state.egressSlot !== "number")
      throw new Error(
        state.egressSlot === "full"
          ? `pod ${pod.project}: host ${spec.id} already holds ${EGRESS_SLOTS} pods with a proxy network, the most one host takes — put this pod on another host, or purge one that is no longer used`
          : `pod ${pod.project}: the host did not give this pod a proxy network (${state.egressSlot === "locked" ? "its ledger stayed locked for a minute" : "the read returned none"}) — run the verb again`,
      );
    const egressPlan = podEgress(
      pod.project,
      members.map((m) => m.manifest),
      {
        gatewayHost: spec.gateway?.host,
        hostAllow: spec.egress?.allow,
        upstream: machine?.model.proxy,
        slot:
          typeof state.egressSlot === "number" ? state.egressSlot : undefined,
      },
    );
    // A member in its own network namespace has the proxy as its ONLY exit
    // (its network is `internal`): no proxy, no safe place for it.
    const isolatedPlans = pod.members.filter((m) => m.netns === "isolated");
    if (isolatedPlans.length && !egressPlan)
      throw new Error(
        `pod ${pod.project}: ${isolatedPlans.map((m) => m.slug).join(", ")} ${isolatedPlans.length === 1 ? "is" : "are"} \`pod.isolated\` and the egress proxy is off — an isolated member's only exit is the proxy; remove \`egress.proxy.enabled: false\` from the members`,
      );
    // Where `ssh -J` reaches them: each sshd's address on the egress network,
    // the one place net's lockdown lets an unprivileged process dial besides the proxy.
    const jumpTargets = egressPlan
      ? isolatedPlans.map(
          (m, i) => `${egressIsolatedIp(egressPlan, i)}:${m.sshPort}`,
        )
      : [];
    if (egressPlan)
      isolatedPlans.forEach((m, i) =>
        isolatedAddresses.set(m.service, egressIsolatedIp(egressPlan, i)),
      );
    // A key CONNECTED from the app (`agents.http[].connect`) is
    // the value of a `perDeveloper` secret that is the bearer of a
    // connect-capable server. The PROVISION never reads it:
    // `net` keeps it live (`images/bin/factory-pod-connections`, run below with
    // `--once` and as a loop for the life of the pod), so a connect or a
    // disconnect reaches the RUNNING pod's proxy within seconds, by a reload,
    // with no member recreated. The provision renders such a secret ALWAYS —
    // its proxy entry (`require: true`, fail closed before a value exists), the
    // members' token, the server wired in every member — and hands net the
    // host store's `NAME__<LOGIN>` as the fallback while nothing is connected.
    const connect = egressPlan
      ? podEgressConnect(
          egressPlan,
          members.map((m) => m.manifest),
        )
      : [];
    const connectBearers = new Set(connect.map((x) => x.bearer));
    // Any OTHER secret every member lists only under `env.optionalSecrets` that
    // the provider does not hold is DROPPED from the proxy (no file source, no
    // token in any member's env) rather than refused: the integration is not
    // wired up yet. A missing REQUIRED one is the error it always was. A
    // `perDeveloper` secret was read under the developer's own name in
    // `openPod` (never the bare one), so the line names what the store lacks.
    const optionalEverywhere = (name: string) =>
      members.every((m) => !m.manifest.env.secrets.includes(name));
    const presentPlan =
      egressPlan &&
      (() => {
        const kept = egressPlan.secrets.filter((sec) => {
          if (connectBearers.has(sec.name)) return true;
          const value = secrets[sec.name];
          if (value !== undefined && value !== "") return true;
          const stored = egressStoreName(sec, input.user);
          const expected =
            stored === sec.name
              ? ""
              : ` (expected as ${stored}, this developer's own)`;
          if (optionalEverywhere(sec.name)) {
            deps.log(
              `egress: ${sec.name} is optional and not in the host's secret store${expected} — the proxy will not swap it and no member holds a token for it`,
            );
            return false;
          }
          throw new MissingSecretsError([stored], "the host's secret store");
        });
        return {
          ...egressPlan,
          secrets: kept,
          connect: [...connectBearers].sort(),
        };
      })();
    for (const { name, bearer } of connect)
      deps.log(
        `egress: ${bearer} is connect-capable (${name}): always wired; the pod's net keeps the connected value live${secrets[bearer] ? ", the host store's value is the fallback" : " — until it is connected the proxy refuses it (403)"}`,
      );
    // The management API's key: minted ONCE per pod, then read back from the
    // host (an unchanged key keeps the proxy's env_file — and so the proxy —
    // as it is).
    const managementKey = presentPlan
      ? (state.egressManagementKey ?? deps.mintToken())
      : undefined;
    const egress: PodEgressFiles | undefined = presentPlan && {
      plan: presentPlan,
      config: renderProxyConfig(presentPlan),
      secrets: Object.fromEntries(
        presentPlan.secrets
          .filter((sec) => !connectBearers.has(sec.name))
          .map((sec) => [sec.name, secrets[sec.name]!]),
      ),
      managementEnv: renderManagementEnvFile(managementKey!),
      connect,
      fallbacks: Object.fromEntries(
        connect.flatMap(({ bearer }) => {
          const v = secrets[bearer];
          return v !== undefined && v !== "" ? [[bearer, v]] : [];
        }),
      ),
    };

    const rendered: PodProvisionMember[] = [];
    const composeMembers = [];
    const registries = new Map<
      string,
      { host: string; user: string; token: string }
    >();
    const addRegistry = (
      imageRef: string,
      pullRef: string | undefined,
      login: string,
    ) => {
      if (!pullRef) return;
      const host = registryHost(imageRef);
      const token = secrets[secretName(pullRef)]!;
      registries.set(`${host}\n${login}\n${token}`, {
        host,
        user: login,
        token,
      });
    };
    for (const m of members) {
      const { manifest } = m;
      const plan = m.plan.plan;
      const computed = await runComputed(manifest, {
        runLocal: deps.runLocal,
        cwd: await fetchComputedScripts(manifest, m.fleet, deps),
        env: deps.env,
        member: { granted: m.fleet.allow?.computedEnv ?? [] },
      });
      const resources = await resolveResourceExports({
        manifest,
        host: spec,
        secrets,
        fetch: deps.fetch,
      });
      // The REST token is minted ONCE per member: an unchanged member keeps
      // the one its on-host redis.env carries (the change gate depends on it).
      const redisRestToken = wantsRedisRest(manifest)
        ? (state.redisTokens[m.plan.service] ?? deps.mintToken())
        : undefined;
      const s3SecretAccessKey = manifest.services.s3
        ? (state.s3Secrets[m.plan.service] ?? deps.mintToken())
        : undefined;
      const fileEnv = resolveEnv({
        manifest,
        plan,
        secrets,
        minted: mintedValues(
          manifest.env.minted,
          state.minted[m.plan.service],
          deps.mintToken,
        ),
        computed,
        resources,
        redisRestToken,
        s3SecretAccessKey,
        egressTokens: egress
          ? Object.fromEntries(
              Object.entries(memberEgressTokens(pod.project, manifest)).filter(
                ([name]) =>
                  egress.plan.secrets.some((sec) => sec.name === name),
              ),
            )
          : undefined,
      });
      const reserved = reservedEnv({
        identity: m.identity,
        plan,
        broker,
        redisRestToken,
        s3SecretAccessKey,
        pod: { sshPort: m.plan.sshPort },
      });
      // A member of the shared namespace never gets the inner-Docker runtime
      // (an inner daemon cannot run there); an isolated one may.
      const isolated = m.plan.netns === "isolated";
      const memberRuntime = chooseRuntime(manifest, runtimes, deps.log, {
        pod: !isolated,
        engine: target.containerEngine,
      });
      const caches = await cachesOf(m);
      rendered.push({
        ...(isolated ? { isolated: true as const } : {}),
        service: m.plan.service,
        slug: m.plan.slug,
        url: m.plan.url,
        sha: m.fleet.sha,
        container: m.plan.container,
        image: imageOf(m),
        volumes: m.plan.volumes,
        paths: m.paths,
        files: {
          manifest: resolvedManifestText(resolvedManifestFor(manifest, plan)),
          envFile: renderEnvFile(fileEnv),
          composeEnv: renderComposeEnvFile(reserved),
          ...(redisRestToken !== undefined
            ? { redisEnv: renderRedisEnvFile(redisRestToken) }
            : {}),
          ...(s3SecretAccessKey !== undefined
            ? { s3Env: renderS3EnvFile(s3SecretAccessKey) }
            : {}),
          ...(gitToken !== undefined ? { gitToken } : {}),
          routes: renderMemberRoutes(
            pod,
            m.plan,
            manifest,
            members.map((x) => ({ member: x.plan, manifest: x.manifest })),
            // The sign-in gate needs the gateway (routes.ts `gated`): a host
            // with no `gateway:` block gets open routes and one warning.
            {
              gated: Boolean(spec.gateway),
              ingress: ingressProvider(spec).routers(spec),
            },
          ),
        },
      });
      composeMembers.push({
        member: m.plan,
        manifest,
        paths: m.paths,
        reservedNames: reserved.map((e) => e.name),
        ...(memberRuntime ? { runtime: memberRuntime } : {}),
        image: imageOf(m),
        ...(gitToken !== undefined ? { gitTokenFile: m.paths.gitToken } : {}),
        ...(caches.length ? { caches } : {}),
      });
      verifyMembers.push({ plan: m.plan, manifest });
      addRegistry(
        manifest.image.ref ?? manifest.image.base,
        pullTokenRef(
          manifest,
          spec,
          manifest.image.ref ?? manifest.image.base,
          {
            member: true,
          },
        ),
        m.identity.login,
      );
    }
    // net's image is the base float of the host's own namespace unless the host
    // spec names a mirror: the host-level pull token, if any.
    addRegistry(netImage, spec.image?.pull?.tokenFrom, input.user);

    // The names this plan drops are written into the record BEFORE DNS is called.
    const unionNames = podPublicHostnames(pod);
    const departed = departedHostnames(
      recordHostnames(state.record),
      unionNames,
    );
    // The pod_dns machine says whether this plan owes DNS a removal it must write down first.
    pendingNames = podDnsEffects(
      podDnsStateOf({
        pendingPrune: pendingPruneFromRecord(state.record).length,
      }),
      "plan",
      { departed: departed.length },
    ).includes("write-pending-prune")
      ? departed
      : [];
    const netEnv = renderNetEnvFile(
      input.user,
      egressPlan,
      egress && managementKey
        ? {
            managementUrl: egressManagementUrl(egress.plan),
            managementPort: EGRESS_MANAGEMENT_PORT,
            managementKey,
            // The capability only where net has something to read with it.
            broker: connect.length ? broker : undefined,
          }
        : undefined,
      jumpTargets,
      podGatewayFrontPorts(spec),
    );
    const files = {
      netEnv,
      compose: renderCompose(
        buildPodModel({
          pod,
          members: composeMembers,
          paths,
          egress: presentPlan,
          machine: machine?.model,
          netImage,
          netEnvNames: envFileNames(netEnv),
        }),
      ),
      record: `${JSON.stringify(
        podRecord({
          pod,
          members,
          selectedAt: deps.now().toISOString(),
          carry: {
            ...carryWithDns(state.record, pendingNames),
            // A select's start: the intent is written with the member it starts.
            ...(options.start ? { starting: options.start } : {}),
          },
        }),
        null,
        2,
      )}\n`,
    };
    // The members' provision hooks run at boot and call the pod's own public
    // names (the object store above all). A pod whose names were removed by a
    // teardown had none yet: the hooks failed with a 502 from the egress proxy.
    // So the names the plan holds are published BEFORE the containers start
    // (add only: a departed name is pruned after the pod is verified, below).
    if (loop.attempt === 1)
      await publishContainerDns({
        spec,
        pod: { project: pod.project, zone: pod.zone, hostnames: unionNames },
        prune: [],
        tunnelId: ctx.tunnelId,
        serverIp: ctx.serverIp,
        secrets,
        fetch: deps.fetch,
        log: deps.log,
        deps,
      });
    deps.log(
      `provision: writing ${paths.dir} (${members.length} member(s)), then compose up${options.unattended ? " (unattended: no running container is recreated)" : ""}`,
    );
    out = await deps.ssh.run(
      target,
      provisionPodScript({
        paths,
        pod,
        fleetPath: input.fleetPath,
        members: rendered,
        files,
        netImage,
        expect: { digest: state.digest },
        selection: {
          entry: input.entry,
          default: input.read.pod?.default
            ? (normaliseRepoUrl(input.read.pod.default)?.slug ??
              input.read.pod.default)
            : undefined,
        },
        registries: [...registries.values()],
        ...(options.unattended ? { unattended: true } : {}),
        ...(egress ? { egress } : {}),
        ...(machine ? { machine } : {}),
      }),
      { log: deps.log },
    );
    const read = loop.attempt;
    loop = podRecordReadNext(loop, podGuardChanged(out) ? "moved" : "applied");
    if (loop.state === "done") break;
    if (loop.state === "exhausted")
      throw new Error(
        `pod ${pod.project}: its record on the host kept changing while it was provisioned (${read} reads) — another verb is writing it; nothing was changed by this run, run it again`,
      );
    deps.log(
      `pod ${pod.project}: the record moved between the read and the lock — reading it again (${read}/${POD_GUARD_ATTEMPTS})`,
    );
  }
  // The host's choice wins over the plan's (a concurrent select, the record's own selected).
  const host = parsePodProvisionOutput(out);
  if (host.selected && pod.members.some((m) => m.slug === host.selected))
    pod = { ...pod, selected: host.selected };

  if (ctx.tailscale) {
    const recorded = deviceIdFromRecord(state.record);
    const joined = await ensureJoined(
      {
        spec,
        target,
        tailscale: ctx.tailscale,
        project: pod.project,
        requireSshd: false,
        deviceId: recorded,
      },
      deps,
      pod.net,
      pod.tailscaleHostname,
    );
    await recordDeviceId(deps, target, paths, joined.deviceId, recorded);
  }

  const verify = await verifyPod({
    spec,
    pod,
    members: verifyMembers,
    paths: { routes: paths.routes },
    composeCmd: podComposeCmd(paths, pod.project),
    target,
    deps: {
      ssh: deps.ssh,
      fetch: deps.fetch,
      sleep: deps.sleep,
      log: deps.log,
    },
  });

  const union = podPublicHostnames(pod);
  await publishContainerDns({
    spec,
    pod: { project: pod.project, zone: pod.zone, hostnames: union },
    prune: departedHostnames(recordHostnames(state.record), union),
    tunnelId: ctx.tunnelId,
    serverIp: ctx.serverIp,
    secrets,
    fetch: deps.fetch,
    log: deps.log,
    deps,
  });
  await settleDns(deps, target, paths, state.record, pendingNames, union);

  const selected = selectedMember(pod, verifyMembers);
  try {
    await verifyPublicRoute({
      spec,
      pod,
      member: selected,
      result: verify,
      deps: { fetch: deps.fetch, sleep: deps.sleep, log: deps.log },
    });
  } catch (error) {
    await logContainerDiagnostics(
      deps,
      target,
      pod.project,
      selected.plan.container,
    );
    throw error;
  }

  // The gate sends people to the app to sign in; say so when it is not there.
  const gated = members.some((m) =>
    m.manifest.ports.some(
      (p) =>
        (p.default || p.pathRouted || p.public) &&
        portAuth(m.manifest, p) === "github",
    ),
  );
  if (spec.gateway && gated)
    await checkAppSignIn(spec, { fetch: deps.fetch, log: deps.log });

  const summary = renderPodOnboarding({
    reach: reachFor(input),
    pod,
    members: members.map((m) => ({
      plan: m.plan,
      manifest: m.manifest,
      ...(isolatedAddresses.has(m.plan.service)
        ? { address: isolatedAddresses.get(m.plan.service)! }
        : {}),
    })),
    verify,
  });
  return {
    pod,
    members,
    verify,
    summary,
    concurrencyKey: ctx.key,
    previous: state.record,
    ...(options.unattended ? { stale: host.stale } : {}),
  };
}

// ── select ───────────────────────────────────────────────────────────────

export interface PodSelectResult {
  pod: PodPlan;
  member: PodMember;
  verify: SelectVerifyResult;
  summary: string;
  concurrencyKey: string;
}

/**
 * The workflow's half of the public switch:
 * `factory-pod-select <slug>` inside `net` — the ONE applier, which takes
 * the pod's flock itself (the same file the engine's verbs take on the
 * host), so this script carries no lock preamble. The applier's exit code
 * travels as `select-rc=` (the ssh seam rejects on non-zero, and the code
 * is what maps to a verdict), its lines as they are. A `net` that is not
 * running is answered with `select-rc=4` — a code the applier never uses —
 * before any exec, so docker's own exit 1 is never read as "applied".
 */
function selectScript(net: string, slug: string): string {
  return `set -u
if [ "$(docker container inspect -f '{{.State.Running}}' ${shellQuote(net)} 2>/dev/null)" != true ]; then
  echo "${dq(net)} is not running — run provision first"
  echo "select-rc=4"
  exit 0
fi
OUT=$(docker exec ${shellQuote(net)} factory-pod-select ${shellQuote(slug)} 2>&1); RC=$?
printf '%s\\n' "$OUT"
echo "select-rc=$RC"
`;
}

/**
 * The ONE record write that finishes a start (pod-member-start-lifecycle.ts), under the pod's flock
 * and only while the record still holds that start's intent (`pod.starting.slug`), in place (the
 * inode every member's read-only mount follows). `promote` drops the intent. `revert` drops the
 * member from `pod.started`, drops the intent and, when the name is on the member, puts it back on
 * the member selected before the start (else the first other container member) in the same edit;
 * it prints that member as `pod-start-reselect=`, for the applier in `net` to load its routes and
 * front door. `pod-start=none`: no such intent, nothing was written.
 */
function podStartOutcomeScript(c: {
  paths: Pick<PodPaths, "dir" | "routes" | "lock" | "record">;
  slug: string;
  outcome: "promote" | "revert";
  /** ISO time a revert stamps as the new `selectedAt`. */
  at: string;
}): string {
  const q = shellQuote;
  const { paths } = c;
  const tmp = `${paths.record}.tmp.start`;
  const edit =
    c.outcome === "promote"
      ? "del(.pod.starting)"
      : `(.pod.starting.previous // "") as $p
  | .pod.started = ((.pod.started // []) - [$s])
  | (if (.pod.started | length) == 0 then del(.pod.started) else . end)
  | del(.pod.starting)
  | if .selected == $s then
      [.repos[] | select(.kind == "container" and .slug != $s)] as $c
      | ((($c | map(select(.slug == $p)))[0]) // $c[0]) as $m
      | if $m == null then . else .selected = $m.slug | .selectedAt = $at | .repo = {url: $m.url, slug: $m.slug, name: $m.name} | .pod.frontDoor.target = $m.sshPort end
    else . end`;
  return `${lockPreamble(paths, "select")}if [ ! -f ${q(paths.record)} ] || [ "$(jq -r '.pod.starting.slug // ""' ${q(paths.record)} 2>/dev/null)" != ${q(c.slug)} ]; then
  echo "pod-start=none"
  exit 0
fi
BEFORE=$(jq -r '.selected // ""' ${q(paths.record)})
jq --arg s ${q(c.slug)} --arg at ${q(c.at)} '${edit}' ${q(paths.record)} > ${q(tmp)} \
  && cat ${q(tmp)} > ${q(paths.record)} || { rm -f ${q(tmp)}; exit 1; }
rm -f ${q(tmp)}
echo "pod-start=${c.outcome === "promote" ? "promoted" : "reverted"}"
AFTER=$(jq -r '.selected // ""' ${q(paths.record)})
if [ "$BEFORE" != "$AFTER" ]; then echo "pod-start-reselect=$AFTER"; fi
`;
}

/**
 * Finish a start: `verified` promotes it, `failed` reverts it (the record first, in one write,
 * then the applier in `net` for the name it put back). Best effort when `strict` is off: the
 * start's own run calls it on its way out and never masks the failure that called it; a write that
 * did not land leaves the intent for the next verb. `strict`: a verb finishing a LEFTOVER start
 * does not go on over an intent it could not finish.
 */
async function finishStart(c: {
  ctx: Pick<PodContext, "paths" | "target"> & { pod: Pick<PodPlan, "net"> };
  slug: string;
  event: "verified" | "failed";
  deps: ContainerDeps;
  strict?: boolean;
}): Promise<void> {
  const { ctx, slug, deps } = c;
  const effects = podMemberStartEffects("starting", c.event);
  const outcome = effects.includes("promote") ? "promote" : "revert";
  let out: string;
  try {
    out = await deps.ssh.run(
      ctx.target,
      podStartOutcomeScript({
        paths: ctx.paths,
        slug,
        outcome,
        at: deps.now().toISOString(),
      }),
      { log: deps.log },
    );
  } catch (error) {
    const msg =
      outcome === "promote"
        ? `select: ${slug} came up but could not be recorded as started: ${(error as Error).message}`
        : `select: could not drop ${slug} from the started members: ${(error as Error).message}`;
    if (c.strict) throw new Error(`${msg} — run the verb again`);
    deps.log(`${msg} (the next verb finishes it)`);
    return;
  }
  const done = /^pod-start=(promoted|reverted|none)$/m.exec(out)?.[1];
  if (done !== (outcome === "promote" ? "promoted" : "reverted")) {
    if (done === "none") return;
    const msg = `select: the record did not take the ${outcome} of ${slug}`;
    if (c.strict) throw new Error(`${msg} — run the verb again`);
    deps.log(`${msg} (the next verb finishes it)`);
    return;
  }
  if (outcome === "promote") return;
  deps.log(`select: ${slug} is no longer recorded as started`);
  const back = /^pod-start-reselect=(\S+)$/m.exec(out)?.[1];
  if (!back || !effects.includes("reselect")) return;
  // The record names it already; the applier loads its routes and moves the front door.
  try {
    const res = await deps.ssh.run(
      ctx.target,
      selectScript(ctx.pod.net, back),
      {
        log: deps.log,
      },
    );
    const { rc, message } = parseSelectOutput(res);
    deps.log(
      rc === 0
        ? `select: ${slug} did not come up — the pod's name is back on ${back}`
        : `select: ${slug} did not come up and ${back} could not be selected again (exit ${rc ?? "?"}: ${message || "no detail"})`,
    );
  } catch (error) {
    deps.log(
      `select: ${slug} did not come up and ${back} could not be selected again: ${(error as Error).message}`,
    );
  }
}

/**
 * A start a run that did not finish left in the record: verified (the name is on it and the
 * pod's routes and front door reach it) and promoted, else reverted, before the verb's own work.
 * Returns whether there was one. Throws when it could not be finished.
 */
async function finishLeftoverStart(
  ctx: PodContext,
  record: AnyContainerRecord | undefined,
  deps: ContainerDeps,
  verb: string,
): Promise<boolean> {
  const intent = startingFromRecord(record);
  if (!intent || !record || !isPodRecord(record)) return false;
  const { slug } = intent;
  deps.log(
    `${verb}: ${slug} was left starting by a run that did not finish — verifying it first`,
  );
  const replanned = replanForHost(ctx, record, deps);
  const member = replanned.members.find((m) => m.plan.slug === slug);
  let ok = false;
  if (member && record.selected === slug) {
    try {
      await verifySelect({
        spec: ctx.input.spec,
        pod: { ...replanned.pod, selected: slug },
        member: { plan: member.plan, manifest: member.manifest },
        paths: { routes: ctx.paths.routes },
        target: ctx.target,
        deps: {
          ssh: deps.ssh,
          fetch: deps.fetch,
          sleep: deps.sleep,
          log: deps.log,
        },
      });
      ok = true;
    } catch (error) {
      deps.log(`${verb}: ${slug} did not verify: ${(error as Error).message}`);
    }
  } else {
    deps.log(
      `${verb}: ${slug} ${member ? "is not the pod's selection any more" : "is no longer a member of the pod"}, so it cannot be verified — its start is undone`,
    );
  }
  await finishStart({
    ctx,
    slug,
    event: ok ? "verified" : "failed",
    deps,
    strict: true,
  });
  if (ok) deps.log(`${verb}: ${slug} is up and recorded as started`);
  return true;
}

function parseSelectOutput(output: string): {
  rc: number | undefined;
  message: string;
} {
  const rc = /^select-rc=(\d+)$/m.exec(output)?.[1];
  const message = output
    .split("\n")
    .filter((l) => l.length > 0 && !/^select-rc=/.test(l))
    .join("\n");
  return { rc: rc === undefined ? undefined : Number(rc), message };
}

export async function selectPod(
  input: PodInput,
  deps: ContainerDeps,
): Promise<PodSelectResult> {
  assertNotOffboarding(input, "select");
  if (!input.entry)
    throw new Error(
      "container select needs --entry <owner/name>: the member to make the pod's public repo",
    );
  const ctx = await openPod(input, deps, { verb: "select" });
  const { paths, target } = ctx;
  const { spec } = input;
  // The host's record: select needs a pod, and its ssh ledger and
  // started members decide the ports the front door is verified against. The
  // applier in `net` takes the pod's flock itself, so this read cannot be
  // guarded by the host's lock; the applier refuses a member the record does
  // not hold, and the verify below reads what the host really did.
  const readHeld = async () =>
    parsePodState(
      await deps.ssh.run(
        target,
        podStateScript(
          paths,
          ctx.planned.kept.map((m) => m.plan.service),
          { wakeFor: { project: ctx.pod.project, verb: "select" } },
        ),
      ),
    );
  let held = await readHeld();
  assertPodVerb(podStateOf(held), "select", ctx.pod.project);
  // A start a run that did not finish left behind is finished first.
  if (await finishLeftoverStart(ctx, held.record, deps, "select")) {
    held = await readHeld();
    assertPodVerb(podStateOf(held), "select", ctx.pod.project);
  }
  const replanned = replanForHost(ctx, held.record, deps);
  const member = replanned.members.find((m) => m.plan.slug === input.entry);
  if (!member)
    throw new Error(
      `container select: --entry ${input.entry} is not a container member of the pod`,
    );
  // An `on-demand` member the host is not running yet is STARTED first, and
  // only it: an unattended provision (never recreates a running container)
  // adds its service, records it as started and moves the name in the same
  // write, with the start's intent (pod-member-start-lifecycle.ts); the member is
  // then verified and the intent promoted, or the whole start reverted.
  const startState = podMemberStartStateOf(
    held.record && isPodRecord(held.record) ? held.record.pod : undefined,
    member.plan.slug,
  );
  if (
    member.plan.start === "on-demand" &&
    podMemberStartEffects(startState, "start").includes("write-starting")
  ) {
    deps.log(
      `select: ${member.plan.slug} is on-demand and not running — starting it (no other container is recreated)`,
    );
    const intent: PodStartingIntent = {
      slug: member.plan.slug,
      // The selection the pod had before this run: where it goes back to if
      // the member does not come up.
      ...(held.record && isPodRecord(held.record)
        ? { previous: held.record.selected }
        : {}),
      at: deps.now().toISOString(),
    };
    let result: PodSelectResult;
    try {
      const started = await provisionPod(input, deps, {
        unattended: true,
        start: intent,
      });
      const now = started.members.find((m) => m.plan.slug === member.plan.slug);
      if (!now)
        throw new Error(
          `select ${member.plan.slug}: the pod did not start it — ${started.pod.members.length} member(s) run`,
        );
      const startedPod: PodPlan = { ...started.pod, selected: now.plan.slug };
      const verify = await verifySelect({
        spec,
        pod: startedPod,
        member: { plan: now.plan, manifest: now.manifest },
        paths: { routes: paths.routes },
        target,
        deps: {
          ssh: deps.ssh,
          fetch: deps.fetch,
          sleep: deps.sleep,
          log: deps.log,
        },
      });
      result = {
        pod: startedPod,
        member: now,
        verify,
        summary: renderSelection({
          reach: reachFor(input),
          pod: startedPod,
          member: { plan: now.plan, manifest: now.manifest },
          verify,
        }),
        concurrencyKey: ctx.key,
      };
    } catch (error) {
      // A member that did not come up must not stay recorded as started
      // with the public name pointing at it: back to the last good one.
      await finishStart({ ctx, slug: member.plan.slug, event: "failed", deps });
      throw error;
    }
    await finishStart({ ctx, slug: member.plan.slug, event: "verified", deps });
    return result;
  }
  const pod: PodPlan = { ...replanned.pod, selected: member.plan.slug };
  deps.log(
    `select: ${pod.project} → ${member.plan.slug} (${member.plan.service}, ssh :${member.plan.sshPort})`,
  );
  const out = await deps.ssh.run(
    target,
    selectScript(pod.net, member.plan.slug),
    { log: deps.log },
  );
  const { rc, message } = parseSelectOutput(out);
  switch (rc) {
    case 0:
      break;
    case 1:
      throw new VerifyError(
        `select ${member.plan.slug}: the applier reported a failure — ${message || "(no detail)"}`,
      );
    case 2:
      throw new Error(
        `select ${member.plan.slug} refused by ${pod.net}: ${message || "(no detail)"}`,
      );
    case 3:
      throw new Error(
        `select ${member.plan.slug}: ${pod.net} holds no pod record — run provision first (${message || "no detail"})`,
      );
    case 4:
      throw new Error(
        `select ${member.plan.slug}: ${pod.net} is not running — run provision first (${message || "no detail"})`,
      );
    default:
      throw new Error(
        `select ${member.plan.slug}: factory-pod-select in ${pod.net} exited ${rc ?? "without a code"} — ${message || "(no detail)"}`,
      );
  }
  const verify = await verifySelect({
    spec,
    pod,
    member: { plan: member.plan, manifest: member.manifest },
    paths: { routes: paths.routes },
    target,
    deps: {
      ssh: deps.ssh,
      fetch: deps.fetch,
      sleep: deps.sleep,
      log: deps.log,
    },
  });
  return {
    pod,
    member,
    verify,
    summary: renderSelection({
      reach: reachFor(input),
      pod,
      member: { plan: member.plan, manifest: member.manifest },
      verify,
    }),
    concurrencyKey: ctx.key,
  };
}

// ── sync ─────────────────────────────────────────────────────────────────

export interface PodSyncResult {
  pod: PodPlan;
  members: { member: PodMember; branch: string }[];
  summary: string;
  concurrencyKey: string;
}

/**
 * `factory-sync` in one or every member, as `repo.user`, with the
 * environment REBUILT from nothing and ONLY that member's `hooks.env`
 * names put back (the single container's rule, per member), then the
 * member's key source re-fetched through the entrypoint's own function.
 * One flock for the whole pass; the pod must be up.
 */
export function podSyncScript(c: {
  paths: PodPaths;
  project: string;
  members: {
    service: string;
    container: string;
    repoUser: string;
    branch: string;
    hooksEnv: readonly string[];
  }[];
  /** The digest of the record the plan was made from (see `provisionPodScript`). */
  expect?: { digest: string } | undefined;
}): string {
  const parts = [lockPreamble(c.paths, "sync")];
  if (c.expect) parts.push(podGuard(c.paths.record, c.expect.digest));
  parts.push(`if ! ${podComposeCmd(c.paths, c.project)} ps --quiet 2>/dev/null | grep -q .; then
  echo "::error::no running pod for project ${dq(c.project)} — run provision first" >&2
  exit 3
fi
SKIPPED=0
`);
  // A member that is not running (a restart loop, a failing hook, not yet in
  // the pod) is SKIPPED with a warning, never a reason to leave the others
  // unsynced; the pass fails only when no member ran. `.State.Running` is
  // false for a restarting container.
  for (const m of c.members) {
    const passthrough = passthroughWords(m.hooksEnv);
    // FACTORY_POD_FILE names the LIVE record (the :ro bind mount, rewritten
    // in place): the workspace pass reads the current set, not a boot copy.
    const inner = `exec env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/home/${word(m.repoUser)} USER=${word(m.repoUser)} LOGNAME=${word(m.repoUser)} FACTORY_MANIFEST=/opt/factory/manifest.json FACTORY_POD_FILE=/opt/factory/pod.json ${passthrough} factory-sync ${shellQuote(m.branch)}`;
    parts.push(`if [ "$(docker container inspect -f '{{.State.Running}}' ${shellQuote(m.container)} 2>/dev/null)" != true ]; then
  echo "::warning::sync: ${dq(m.service)} (${dq(m.container)}) is not running — skipped" >&2
  SKIPPED=$((SKIPPED+1))
else
  echo "sync: ${dq(m.service)} ← origin/${dq(m.branch)}"
  docker exec -u ${shellQuote(m.repoUser)} ${shellQuote(m.container)} sh -c ${shellQuote(inner)}
  docker exec ${shellQuote(m.container)} bash -c 'FACTORY_ENTRYPOINT_SOURCED=1 . /opt/factory/entrypoint.sh; factory_read_config; ensure_repo_user; write_git_credentials; clone_workspaces; write_ssh_keysource; prefetch_authorized_keys'
fi
`);
  }
  parts.push(`if [ "$SKIPPED" -eq ${c.members.length} ]; then
  echo "::error::sync: no member of ${dq(c.project)} is running — run provision first" >&2
  exit 3
fi
`);
  return parts.join("");
}

export async function syncPod(
  input: PodInput,
  deps: ContainerDeps,
  opts: { branch?: string | undefined } = {},
): Promise<PodSyncResult> {
  assertNotOffboarding(input, "sync");
  const ctx = await openPod(input, deps, { verb: "sync" });
  const { paths, target } = ctx;
  const { spec } = input;
  let pod = ctx.pod;
  let members: { member: PodMember; branch: string }[] = [];
  let held: PodHostState = parsePodState("");
  // Read where it is applied: the plan comes from the host's record
  // (its ssh ledger, its started on-demand members), and the script checks
  // under the pod's flock that the record is still that one.
  let loop = podRecordReadStart();
  for (;;) {
    held = parsePodState(
      await deps.ssh.run(
        target,
        podStateScript(
          paths,
          ctx.planned.kept.map((m) => m.plan.service),
          { wakeFor: { project: ctx.pod.project, verb: "sync" } },
        ),
      ),
    );
    assertPodVerb(podStateOf(held), "sync", ctx.pod.project);
    // A start a run left in the record is finished first, then the record is read again.
    loop = podRecordReadNext(loop, "read", {
      leftoverPending: startingFromRecord(held.record) !== undefined,
    });
    if (loop.state === "finishing-leftover") {
      await finishLeftoverStart(ctx, held.record, deps, "sync");
      loop = podRecordReadNext(loop, "leftover_finished");
      continue;
    }
    const replanned = replanForHost(ctx, held.record, deps);
    pod = replanned.pod;
    const chosen = input.entry
      ? replanned.members.filter((m) => m.plan.slug === input.entry)
      : replanned.members;
    if (chosen.length === 0)
      throw new Error(
        `container sync --entry ${input.entry}: not a container member of the pod (members: ${replanned.members.map((m) => m.plan.slug).join(", ")})`,
      );
    members = chosen.map((member) => ({
      member,
      branch:
        opts.branch ??
        member.manifest.sync.branch ??
        member.manifest.repo.defaultBranch,
    }));
    deps.log(
      `sync: ${pod.project} ← ${members.map((m) => `${m.member.plan.service}@${m.branch}`).join(", ")}`,
    );
    const out = await deps.ssh.run(
      target,
      podSyncScript({
        paths,
        project: pod.project,
        expect: { digest: held.digest },
        members: members.map((m) => ({
          service: m.member.plan.service,
          container: m.member.plan.container,
          repoUser: m.member.manifest.repo.user,
          branch: m.branch,
          hooksEnv: m.member.manifest.hooks.env,
        })),
      }),
      { log: deps.log },
    );
    const read = loop.attempt;
    loop = podRecordReadNext(loop, podGuardChanged(out) ? "moved" : "applied");
    if (loop.state === "done") break;
    if (loop.state === "exhausted")
      throw new Error(
        `pod ${pod.project}: its record on the host kept changing while it was synced (${read} reads) — another verb is writing it; nothing was synced, run it again`,
      );
    deps.log(
      `pod ${pod.project}: the record moved between the read and the lock — reading it again (${read}/${POD_GUARD_ATTEMPTS})`,
    );
  }
  if (ctx.tailscale) {
    const recorded = deviceIdFromRecord(held.record);
    const joined = await ensureJoined(
      {
        spec,
        target,
        tailscale: ctx.tailscale,
        project: pod.project,
        requireSshd: false,
        deviceId: recorded,
      },
      deps,
      pod.net,
      pod.tailscaleHostname,
    );
    await recordDeviceId(deps, target, paths, joined.deviceId, recorded);
  }
  const owed = pendingPruneFromRecord(held.record);
  await publishContainerDns({
    spec,
    pod: {
      project: pod.project,
      zone: pod.zone,
      hostnames: podPublicHostnames(pod),
    },
    prune: owed,
    tunnelId: ctx.tunnelId,
    serverIp: ctx.serverIp,
    secrets: ctx.secrets,
    fetch: deps.fetch,
    log: deps.log,
    deps,
  });
  if (owed.length)
    await settleDns(
      deps,
      target,
      paths,
      held.record,
      [],
      podPublicHostnames(pod),
    );
  return {
    pod,
    members,
    summary: renderPodSyncSummary({
      reach: reachFor(input),
      pod,
      members: members.map((m) => ({
        plan: m.member.plan,
        manifest: m.member.manifest,
        branch: m.branch,
      })),
    }),
    concurrencyKey: ctx.key,
  };
}

// ── teardown / purge ─────────────────────────────────────────────────────

export interface PodTeardownResult {
  pod: PodPlan;
  volumesRemoved: boolean;
  summary: string;
  concurrencyKey: string;
}

/**
 * The WHOLE pod comes down (`--entry` is refused by
 * `input.ts`). `compose down --remove-orphans` — with `-v` ONLY for a
 * purge, the one place it appears — then, for a teardown, an explicit
 * `docker volume rm` of the keys of every member whose ON-HOST
 * manifest.json says `teardown.preserveVolumes: false` (read from the
 * host, so a departed member's policy counts too); every pod file, the
 * routes and the record are removed; the lock file stays (it is the
 * flock).
 */
export function podTeardownScript(c: {
  paths: PodPaths;
  project: string;
  removeVolumes: boolean;
  /** The public names the plan holds: written into the record's `pendingPrune` beside every name the record itself holds. */
  hostnames?: readonly string[] | undefined;
  /**
   * Finishing a teardown a sync SAW half done: under the flock the record is read again, and a pod that is no
   * longer `tearing-down` (its developer finished it and provisioned again while the sync queued) is left
   * alone. Without it the script marks and removes whatever record it finds.
   */
  onlyIfTearingDown?: boolean | undefined;
}): string {
  const { paths, project } = c;
  const q = shellQuote;
  const v = c.removeVolumes ? " -v" : "";
  const parts = [lockPreamble(paths, c.removeVolumes ? "purge" : "teardown")];
  if (c.onlyIfTearingDown)
    parts.push(`# pod-teardown-only-if-tearing-down
if [ "$(jq -r '.phase // ""' ${q(paths.record)} 2>/dev/null || echo "")" != "tearing-down" ]; then
  echo "pod-teardown-skipped=${dq(project)} is no longer tearing down"
  exit 0
fi
`);
  parts.push(releaseLine(paths, project));
  // The record is read HERE, under the flock: what the engine removes
  // from DNS and the tailnet is what the host held when the pod came down, not
  // what an earlier read saw. A pod's record is then marked `tearing-down`
  // BEFORE anything is removed and kept until the engine has removed the names
  // and the device (`podTeardownFinishScript`), so a run that stops halfway is
  // finished by the next verb. A v1 or record-less layout has nothing to keep.
  parts.push(`${POD_DIGEST_FN}
if [ -f ${q(paths.record)} ]; then echo "pod-record-begin"; cat ${q(paths.record)}; echo; echo "pod-record-end"; fi
echo "pod-record-digest=$(pod_digest ${q(paths.record)})"
KEEP_RECORD=0
if [ -f ${q(paths.record)} ] && [ "$(jq -r '.v // 1' ${q(paths.record)} 2>/dev/null || echo 1)" = 2 ]; then
  # In place (cat >), like every other write of this file: the containers bind-mount it.
  jq --argjson extra ${q(JSON.stringify([...(c.hostnames ?? [])]))} '.phase = "tearing-down" | .pod.dns.pendingPrune = ((.pod.dns.pendingPrune // []) + (.pod.dns.published // []) + [.repos[]? | select(.kind == "container") | .hostnames[]?] + $extra | unique)' ${q(paths.record)} > ${q(`${paths.record}.mark`)} && cat ${q(`${paths.record}.mark`)} > ${q(paths.record)} && rm -f ${q(`${paths.record}.mark`)} && KEEP_RECORD=1
fi
`);
  // The egress network too: Traefik sits on it while an isolated member
  // answers there (a no-op script line for every other pod).
  parts.push(traefikLeaveScript(project, [egressNetworkName(project)]));
  parts.push(`if [ -f ${q(paths.compose)} ]; then
  ${podComposeCmd(paths, project)} down --remove-orphans${v}
elif docker ps -a --filter ${q(`label=com.docker.compose.project=${project}`)} --format '{{.ID}}' | grep -q .; then
  docker compose -p ${q(project)} down --remove-orphans${v}
else
  echo "no pod found for project ${dq(project)}"
fi
`);
  if (c.removeVolumes) parts.push(purgeVolumesScript(project));
  else
    parts.push(`# A member whose own file opted out of preserving volumes (teardown.preserveVolumes: false) loses its keys — and only its.
# (jq's // operator also replaces false, so the opt-out is compared, not defaulted.)
for m in ${q(paths.dir)}/*/manifest.json; do
  [ -f "$m" ] || continue
  svc=$(basename "$(dirname "$m")")
  if [ "$(jq -r 'if .teardown.preserveVolumes == false then "false" else "true" end' "$m" 2>/dev/null || echo true)" = false ]; then
    for k in repo-data postgres-data ssh-keys docker-data redis-data s3-data; do
      docker volume rm ${q(`${project}_`)}"$svc-$k" >/dev/null 2>&1 && echo "removed volume ${dq(project)}_$svc-$k" || true
    done
    # Those of its compose file's services, by the name they all start with.
    for v in $(docker volume ls -q | grep -F ${q(`${project}_`)}"$svc-svc_" || true); do
      case "$v" in ${q(`${project}_`)}"$svc-svc_"*) docker volume rm "$v" >/dev/null 2>&1 && echo "removed volume $v" || true ;; esac
    done
  fi
done
`);
  // Every member directory and every stray staged file go — not only dirs
  // holding a manifest: a refused or failed provision may have left `.tmp`
  // files (0600, credential-bearing). The `*/` glob keeps the hidden
  // `.migrate-<ts>` backups.
  parts.push(`rm -f ${q(paths.routes)} ${q(paths.routesTmp)} ${q(paths.netEnv)} ${q(paths.compose)}
[ "$KEEP_RECORD" = 1 ] || rm -f ${q(paths.record)}
rm -rf ${q(paths.routesDir)}
rm -f ${q(paths.dir)}/*.tmp ${q(paths.dir)}/*.tmp.sel ${q(`${paths.record}.mark`)}
for d in ${q(paths.dir)}/*/; do [ -d "$d" ] && rm -rf "$d" || true; done
rmdir ${q(paths.dir)} 2>/dev/null || true
`);
  // The proxy network's slot goes back to the host with the volumes; a
  // teardown keeps it, as it keeps them.
  if (c.removeVolumes) parts.push(egressSlotReleaseScript(paths, project));
  return parts.join("");
}

/**
 * A pod CLOSED: under the pod's flock every container of the project is stopped, and
 * nothing is removed (volumes, files, the record, the names, the device all stay), so the owner
 * being allowed again is one `provision` or the next sync away from a running pod. Safe to run
 * again: stopping a stopped pod is a no-op.
 */
export function podCloseScript(c: {
  paths: PodPaths;
  project: string;
}): string {
  const q = shellQuote;
  return `${lockPreamble(c.paths, "close")}${releaseLine(c.paths, c.project)}if [ -f ${q(c.paths.compose)} ]; then
  ${podComposeCmd(c.paths, c.project)} stop
  echo "pod-closed=${dq(c.project)}"
else
  echo "no pod found for project ${dq(c.project)}"
fi
`;
}

/**
 * The last step of a teardown or purge, after the engine removed the pod's DNS
 * names and its tailnet device: under the flock, the record a teardown marked
 * `tearing-down` goes, and with it the pod. A record that is not marked (a pod
 * provisioned again meanwhile) is left alone.
 */
export function podTeardownFinishScript(c: { paths: PodPaths }): string {
  const q = shellQuote;
  const { paths } = c;
  return `${lockPreamble(paths, "teardown")}if [ -f ${q(paths.record)} ] && [ "$(jq -r '.phase // ""' ${q(paths.record)} 2>/dev/null)" = tearing-down ]; then
  rm -f ${q(paths.record)}
  echo "pod-removed=1"
fi
rmdir ${q(paths.dir)} 2>/dev/null || true
`;
}

async function downPod(
  input: PodInput,
  deps: ContainerDeps,
  removeVolumes: boolean,
): Promise<PodTeardownResult> {
  const verb = removeVolumes ? "purge" : "teardown";
  const ctx = await openPod(input, deps, { verb });
  const { pod, paths, target } = ctx;
  const { spec } = input;
  deps.log(
    `${verb}: pod ${pod.project} (${pod.members.map((m) => m.service).join(", ")}; volumes ${removeVolumes ? "REMOVED" : "kept unless a member opted out"})`,
  );
  // The RECORD's names too: a member dropped by a denial or de-listed since
  // the last sync is not in the re-planned union, but its tagged names are
  // still the pod's — read before the script removes the record.
  const union = podPublicHostnames(pod);
  // The record is read by the teardown script itself, under the pod's flock,
  // so a provision that ran just before is in it.
  const state = parsePodState(
    await deps.ssh.run(
      target,
      podTeardownScript({
        paths,
        project: pod.project,
        removeVolumes,
        hostnames: union,
      }),
      { log: deps.log },
    ),
  );
  await removeContainerDns({
    spec,
    pod: { project: pod.project, zone: pod.zone, hostnames: union },
    prune: departedHostnames(recordHostnames(state.record), union),
    secrets: ctx.secrets,
    fetch: deps.fetch,
    log: deps.log,
    deps,
  });
  // A device that is not removed keeps the record: it is where the id is kept, so the next run
  // (or the cron's fleet sync) finishes the removal instead of leaving a device nobody names.
  let deviceProblem: string | undefined;
  if (ctx.tailscale) {
    try {
      const r = await removePodDevices({
        spec,
        target,
        tailscale: ctx.tailscale,
        project: pod.project,
        hostname: pod.tailscaleHostname,
        record: state.record,
        deps,
      });
      if (r.failed.length)
        deviceProblem = `${r.failed.length} tailnet device(s) could not be removed`;
    } catch (e) {
      deviceProblem = `tailnet device removal failed (${(e as Error).message})`;
    }
  }
  if (deviceProblem) {
    deps.log(`::warning::${deviceProblem}`);
    throw new Error(
      `${verb} is not finished: ${deviceProblem}; the record of ${pod.tailscaleHostname} remains, run ${verb} again`,
    );
  }
  // Everything is gone: the record goes last. (A DNS removal that threw above
  // leaves it marked `tearing-down`: the next verb finishes the removal.)
  await deps.ssh.run(target, podTeardownFinishScript({ paths }), {
    log: deps.log,
  });
  return {
    pod,
    volumesRemoved: removeVolumes,
    summary: renderPodTeardownSummary({ pod, volumesRemoved: removeVolumes }),
    concurrencyKey: ctx.key,
  };
}

/** `teardown` keeps every volume except those of a member whose own file says `preserveVolumes: false`. */
export function teardownPod(
  input: PodInput,
  deps: ContainerDeps,
): Promise<PodTeardownResult> {
  return downPod(input, deps, false);
}

/** `purge` removes every volume of the pod — the databases, the clones, the keys, the workspaces. */
export function purgePod(
  input: PodInput,
  deps: ContainerDeps,
): Promise<PodTeardownResult> {
  return downPod(input, deps, true);
}
