/**
 * The four container verbs: `provision`, `sync`, `teardown`, `purge`.
 * Every external edge is a `ContainerDeps` seam, so the whole flow runs under
 * test with fakes.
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
import * as path from "node:path";
import { messageOf } from "@clankerlabs/common/core/values";
import { sha256 } from "../shared/values.ts";
import type { TailscaleClient } from "../providers/access/tailscale.ts";
import { ActionNeededError } from "../shared/action-needed.ts";
import { shellQuote } from "../host/converge.ts";
import type { Step } from "../host/dns-gate.ts";
import { openHostStack, targetFromOutputs } from "../host/stack.ts";
import { resolveSshTarget } from "../host/ssh-target.ts";
import { type ContainerPlan, planContainer } from "../plan/plan.ts";
import { buildContainerModel, wantsRedisRest } from "../pod/build.ts";
import { ingressProvider } from "../providers/ingress/index.ts";
import { declaresComposeRuntime } from "../runtime/compose/host-spec.ts";
import { containerName, renderCompose } from "../runtime/compose/render.ts";
import { applyPod, removePod } from "../runtime/compose/stage.ts";
import { normaliseRepoUrl } from "../schema/fleet.ts";
import { secretName } from "../schema/refs.ts";
import { resolvedManifestText } from "../schema/resolved.ts";
import { isMachineImage, registryHost } from "../schema/safe.ts";
import type { SshTarget } from "../transport/ssh.ts";
import { brokerFor } from "./broker.ts";
import {
  newRestoreTrack,
  restoreAdvance,
  type RestoreTrack,
} from "./checkpoint-restore-lifecycle.ts";
import {
  type CheckpointRestore,
  discardRestore,
  restoreCheckpoint,
  runningCheckpointImages,
} from "./checkpoint.ts";
import { fetchComputedScripts } from "./computed-scripts.ts";
import { resolvedManifestFor } from "./resolved-manifest.ts";
import type { ContainerDeps } from "./deps.ts";
import { publishContainerDns, removeContainerDns } from "./dns.ts";
import { engineImageOf, signedEngineImages } from "./engine-images.ts";
import {
  type EnvEntry,
  renderComposeEnvFile,
  renderEnvFile,
  reservedEnv,
  resolveEnv,
  runComputed,
} from "./env.ts";
import { TRAEFIK_CONTAINER } from "./front-network.ts";
import { podGitToken } from "./git-token.ts";
import {
  lockPreamble,
  passthroughWords,
  purgeVolumesScript,
  rejoinScript,
  traefikJoinScript,
  traefikLeaveScript,
  word,
} from "./host-scripts.ts";
import {
  actorIdentity,
  type ActorIdentity,
  type AuthorisedVia,
  authorizeActor,
  authorizeOffboarder,
} from "./identity.ts";
import {
  assertMemberAllowed,
  assertNotOffboarding,
  type ContainerInput,
} from "./container-input.ts";
import {
  concurrencyKey,
  containerPaths,
  type ContainerPaths,
} from "./layout.ts";
import {
  machineEgressScript,
  provisionMachineEgress,
  type ProvisionMachineEgress,
} from "./machine-egress.ts";
import { mintedReadLines, mintedValues, parseMinted } from "./minted.ts";
import { orgTokenSource } from "./org-token.ts";
import type { ContainerRecord } from "./pod-record.ts";
import { resolveResourceExports } from "./resources.ts";
import { containerRoutesGated, renderRoutes } from "./routes.ts";
import { dq, heredoc } from "./script-text.ts";
import {
  brokerPerson,
  containerSecretNames,
  optionalContainerSecretNames,
  podStageSecrets,
  pullTokenRef,
  resolveContainerSecrets,
} from "./secrets.ts";
import { reachFor } from "./shell.ts";
import {
  renderOnboarding,
  renderSyncSummary,
  renderTeardownSummary,
} from "./summary.ts";
import { ensureJoined, type JoinContext } from "./tailnet-join.ts";
import { logContainerDiagnostics } from "./diagnostics.ts";
import {
  mintContainerAuthKey,
  removeContainerDevices,
  tailscaleClient,
} from "./tailscale.ts";
import { usernsHelper, usernsOwnCall } from "./userns.ts";
import { chooseRuntime, RUNTIME_PROBE } from "./runtime-probe.ts";
import { verifyContainer } from "./verify.ts";
import { verifyPublicRoute } from "./public-route.ts";
import type { VerifyResult } from "./verify-result.ts";

/**
 * The four verbs of a single container: `provision`, `sync`, `teardown`, `purge`.
 * Every external edge is a `ContainerDeps` seam, so the whole flow runs under test with fakes.
 *
 * What is shared by all four (`openContainer`): the actor, the plan, the host stack (for
 * `serverIp`/`tunnelId`, the only two outputs a container needs), every secret the manifest and the host
 * name, and the SSH target. What is deliberately NOT here: a stack apply. A container is host files +
 * `docker compose up`, and N developers provisioning in parallel must not serialise on the host stack.
 *
 * Concurrency: the caller workflow keys on `concurrencyKey()` (`container:{host}:{user}:{repo}`); the
 * host side holds an flock on the project for the duration of each remote script, so two runners that
 * raced the workflow-level mutex still cannot interleave `up` and `down`.
 */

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

function composeCmd(paths: ContainerPaths, project: string): string {
  // `--env-file` only when the reserved file exists: teardown after a
  // partial provision must still find the stack.
  return `docker compose -p ${shellQuote(project)} -f ${shellQuote(paths.compose)} $([ -f ${shellQuote(paths.composeEnv)} ] && printf -- '--env-file %s' ${shellQuote(paths.composeEnv)})`;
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
  const auth = {
    fetch: deps.fetch,
    orgToken: orgTokenSource(spec, secrets, deps.fetch),
    log: deps.log,
  };
  let via: AuthorisedVia;
  if (input.by && input.by !== user) {
    await authorizeOffboarder(manifest, input.by, user, auth);
    via = "org";
  } else {
    via = await authorizeActor(manifest, user, auth);
  }

  const outputs = await opened.stack.outputs();
  const t = targetFromOutputs(spec, outputs);
  // Over the tailnet when the host spec says so (host/ssh-target.ts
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
# over a project that is there already this prints Recreating, not Creating,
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

/**
 * Takes back what the checkpoint restore made, after a failed provision
 * (checkpoint-restore-lifecycle.ts decides whether anything is owed).
 */
export async function takeBackRestore(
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
      `checkpoint ${id}: the provision failed and what the restore made could not be removed (${messageOf(error)}); run the same command again to go on`,
    );
  }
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
  const record = containerRecord(input, plan);
  const own = {
    routes: renderRoutes(manifest, plan, {
      ingress: ingressProvider(spec).routers(spec),
      gated: containerRoutesGated(spec, plan.zone),
    }),
    manifest: resolvedManifestText(resolvedManifest),
    envFile: renderEnvFile(fileEnv),
    record: `${JSON.stringify(record, null, 2)}\n`,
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
  const imageRef = manifest.image.ref ?? manifest.image.base;
  const pullRef = pullTokenRef(manifest, spec, imageRef, {
    member: input.fleet !== undefined,
  });
  const registry = pullRef
    ? {
        host: registryHost(imageRef),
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
      repoUrl: record.repo.url,
      registry,
      machine,
      builtHere: isMachineImage(imageRef) ? imageRef : undefined,
    }),
    { log: deps.log },
  );
  if (declared)
    await applyPod(spec, deps, {
      model,
      // The files the container reads at start: a change is a new container, as `--force-recreate` was.
      inputs: sha256(JSON.stringify(own)),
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
  // tunnel, or the provision FAILS (verify.ts).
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

function joinContext(ctx: ContainerContext): JoinContext {
  return {
    spec: ctx.input.spec,
    target: ctx.target,
    tailscale: ctx.tailscale!,
    project: ctx.plan.project,
  };
}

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
 * keeps them by default; purge always removes them). `docker compose -p <project> down` finds the stack by label
 * when the generated file is absent. Every generated file is removed; the
 * route goes with the file (Traefik watches the directory).
 */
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
