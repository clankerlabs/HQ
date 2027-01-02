import type { PodMemberPlan, PodPlan } from "../plan/plan.ts";
import {
  buildPodModel,
  podFixedMemoryMib,
  wantsRedisRest,
} from "../pod/build.ts";
import { portAuth } from "../pod/routes.ts";
import { ingressProvider } from "../providers/ingress/index.ts";
import { MissingSecretsError } from "../providers/secrets/types.ts";
import { renderCompose } from "../runtime/compose/render.ts";
import { normaliseRepoUrl } from "../schema/fleet.ts";
import { secretName } from "../schema/refs.ts";
import {
  type ResolvedManifest,
  resolvedManifestText,
} from "../schema/resolved.ts";
import { registryHost } from "../schema/safe.ts";
import { admitNewPod } from "./admission.ts";
import { brokerFor } from "./broker.ts";
import {
  ARCH_PROBE,
  type CacheVolume,
  memberCacheVolumes,
  parseArch,
} from "./cache.ts";
import {
  newRestoreTrack,
  restoreAdvance,
  type RestoreTrack,
} from "./checkpoint-restore-lifecycle.ts";
import {
  type CheckpointRestore,
  discardRestore,
  type Registry,
  restoreCheckpoint,
  runningCheckpointImages,
} from "./checkpoint.ts";
import { fetchComputedScripts } from "./computed-scripts.ts";
import { resolvedManifestFor } from "./resolved-manifest.ts";
import type { ContainerDeps } from "./deps.ts";
import { departedHostnames, publishContainerDns } from "./dns.ts";
import {
  EGRESS_MANAGEMENT_PORT,
  EGRESS_SLOTS,
  egressIsolatedIp,
  egressManagementUrl,
  egressStoreName,
  memberEgressTokens,
  podEgress,
  podEgressConnect,
  podWantsEgress,
  renderProxyConfig,
} from "./egress.ts";
import {
  engineImageOf,
  signedEngineImages,
  signedNetImage,
} from "./engine-images.ts";
import {
  envFileNames,
  renderComposeEnvFile,
  renderEnvFile,
  renderManagementEnvFile,
  renderNetEnvFile,
  renderRedisEnvFile,
  renderS3EnvFile,
  reservedEnv,
  resolveEnv,
  runComputed,
} from "./env.ts";
import { podGatewayFrontPorts } from "./front-network.ts";
import { podGitToken } from "./git-token.ts";
import { assertNotOffboarding, type PodInput } from "./container-input.ts";
import { provisionMachineEgress } from "./machine-egress.ts";
import { mintedValues } from "./minted.ts";
import { joinPod } from "./pod-devices.ts";
import { podDnsEffects, podDnsStateOf } from "./pod-dns-lifecycle.ts";
import { assertPodVerb, podStateOf } from "./pod-lifecycle.ts";
import {
  podStartAbandoned,
  type PodStartingIntent,
} from "./pod-member-start-lifecycle.ts";
import { openPod, podComposeCmd, type PodMember } from "./pod-open.ts";
import {
  type PodEgressFiles,
  type PodProvisionMember,
  provisionPodScript,
} from "./pod-provision-script.ts";
import {
  POD_GUARD_ATTEMPTS,
  podRecordReadNext,
  podRecordReadStart,
} from "./pod-record-read-lifecycle.ts";
import {
  type AnyContainerRecord,
  carryWithDns,
  isPodRecord,
  pendingPruneFromRecord,
  podRecord,
  recordHostnames,
  settleDns,
  startingFromRecord,
} from "./pod-record.ts";
import { finishLeftoverStart } from "./pod-start.ts";
import {
  parsePodProvisionOutput,
  parsePodState,
  PodAsleepError,
  PodGoneError,
  podGuardChanged,
  type PodHostState,
  type PodStale,
  podStateScript,
  replanForHost,
} from "./pod-state.ts";
import { resolveResourceExports } from "./resources.ts";
import {
  podPublicHostnames,
  renderMemberRoutes,
  ungatedPorts,
  ungatedPortsMessage,
} from "./routes.ts";
import { brokerPerson, pullTokenRef } from "./secrets.ts";
import { reachFor } from "./shell.ts";
import { takeBackRestore } from "./single-container.ts";
import { renderPodOnboarding } from "./summary.ts";
import { logContainerDiagnostics } from "./diagnostics.ts";
import { checkAppSignIn, verifyPublicRoute } from "./public-route.ts";
import { chooseRuntime, RUNTIME_PROBE } from "./runtime-probe.ts";
import type { PodVerifyResult } from "./verify-result.ts";
import { selectedMember, verifyPod } from "./verify.ts";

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
    const member = members.find(
      (m) => m.plan.service === restored.subject.service,
    );
    if (!member)
      throw new Error(
        `pod ${pod.project}: checkpoint ${restored.meta.id} is of ${restored.subject.repo.slug ?? restored.subject.repo.name}, which is not a member this provision runs; nothing was changed`,
      );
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
  const imageOf = (m: PodMember) => {
    if (restored && m.plan.service === restored.subject.service)
      return restored.image;
    const engineImage = engineImageOf(m.manifest);
    return (
      running.get(m.plan.container) ??
      (engineImage !== undefined
        ? pinnedMemberImages.get(engineImage)!
        : m.manifest.image.ref!)
    );
  };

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
        `pod ${pod.project}: the host holds a v${state.record.v} record${isPodRecord(state.record) ? ` (selected ${state.record.selected})` : ` (single container ${state.record.repo.url})`}`,
      );
    // The pod's state decides whether this verb is legal (pod-lifecycle.ts). A
    // single container under the pod's name is refused by the script, under the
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
    const addresses = Boolean(spec.gateway?.peopleMayAllow);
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
      addresses,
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
      const imageRef = manifest.image.ref ?? manifest.image.base;
      addRegistry(
        imageRef,
        pullTokenRef(manifest, spec, imageRef, { member: true }),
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
            broker: connect.length || addresses ? broker : undefined,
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

  await joinPod({ ctx, pod, record: state.record, deps });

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
