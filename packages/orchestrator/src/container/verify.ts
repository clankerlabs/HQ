import type { ContainerPlan, PodPlan } from "../plan/plan.ts";
import {
  composeServiceKey,
  REDIS_REST_SERVICE,
  REDIS_SERVICE,
  S3_SERVICE,
  wantsRedisRest,
} from "../pod/build.ts";
import { usesPrivateNetwork } from "../providers/access/index.ts";
import { containerName } from "../runtime/compose/render.ts";
import { POD_FRONT_DOOR_PORT } from "../schema/fleet.ts";
import type { HostSpec } from "../schema/host.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import type { SshTarget } from "../transport/ssh.ts";
import { awaitBootstrap } from "./bootstrap-probe.ts";
import { podEgress, podWantsEgress } from "./egress.ts";
import { frontNetwork, TRAEFIK_CONTAINER } from "./front-network.ts";
import { collectHookWarnings } from "./hook-report.ts";
import type { ContainerPaths } from "./layout.ts";
import {
  apexTargetScript,
  EGRESS_CHAIN,
  factoryStartStatusScript,
  FRONT_DOOR_CHAIN,
  frontDoorProbeScript,
  healMembersScript,
  isolationProbeScript,
  MEMBER_HEALTH_PROBE_ATTEMPTS,
  MEMBER_HEALTH_PROBE_DELAY_S,
  MEMBER_PORT_PROBE_ATTEMPTS,
  MEMBER_PORT_PROBE_DELAY_S,
  memberHealthProbeScript,
  type MemberHealthTarget,
  memberPortProbeScript,
  namespaceCheckScript,
  parseApexTarget,
  parseApexUrls,
  parseFrontDoorProbe,
  parseIsolationProbe,
  parseMemberHealthProbe,
  parseMemberPortProbe,
  parseNamespaceCheck,
  parsePodHostKey,
  parsePostureProbe,
  podHostKeyScript,
  postureProbeScript,
  TAILNET_PROBE_ADDRESS,
  TAILNET_PROBE_PORT,
} from "./pod-probes.ts";
import {
  assertFrontEndpoints,
  verifyFrontNetwork,
} from "./front-network-probe.ts";
import { verifyPublicRoute } from "./public-route.ts";
import {
  parseTailscaleProbe,
  reportKeyExchange,
  TAILSCALE_PROBE_ATTEMPTS,
  TAILSCALE_PROBE_DELAY_S,
  tailscaleProbeScript,
} from "./tailnet-probe.ts";
import {
  parseTraefikProbe,
  TRAEFIK_PROBE_ATTEMPTS,
  TRAEFIK_PROBE_DELAY_S,
  traefikOrigin,
  traefikProbeScript,
} from "./traefik-probe.ts";
import {
  type PodVerifyMember,
  type PodVerifyResult,
  type VerifyDeps,
  VerifyError,
  type VerifyResult,
} from "./verify-result.ts";

/**
 * The checks that turn a SILENTLY-DEAD environment into a FAILED run.
 * Each is a small remote script
 * whose output is parsed here, so the decision — fail, warn, pass — is in
 * TypeScript and under test, and the script is pinned by the same test.
 *
 *   1. Traefik, on the host, with the Host header and the manifest's default
 *      health path: a 404 means Traefik has no router for the hostname (the
 *      route file was not written or not loaded) and 000 means Traefik itself
 *      is unreachable. 200/401/403/502/503 all mean "a router exists and
 *      forwards" — the backend may still be booting — so those pass and only
 *      404/000 after the window FAILS.
 *   2. Tailscale + sshd, via `docker exec`: the device must be online under
 *      the rendered name and sshd must listen on :22, or nobody can reach the
 *      box. A FAIL on a Tailscale host; skipped on a host with `access.provider: none`.
 *   3. The public probe, from the runner through the tunnel, AFTER the
 *      container's DNS is published (`verifyPublicRoute`, a separate step
 *      because the hostname does not resolve before then):
 *      `https://{hostnames.default}{ports[default].health ?? "/"}` must
 *      answer HTTP 200 — exactly 200 — or, on a port behind the sign-in gate (every
 *      public port but `auth: none`), the gate's own 302 to the
 *      app's `/auth/pod?next=`: the route exists and the gate is on, and
 *      the APP's liveness is the in-`net` member probe's question (4 below
 *      for a pod). Every public default port is probed; a listener that
 *      never answers is the "provisioned but dead" case this probe exists to catch,
 *      and `public: false` is the only opt-out.
 *   0. Before any of them, the entrypoint's BOOTSTRAP markers (`healthy`, `booted`)
 *      (`bootstrapProbeScript`, `/run/factory/healthy`): compose
 *      returns as soon as the process starts, while the clone, the lifecycle
 *      hooks (a cold `pnpm install --frozen-lockfile` on an empty volume) and factory-start run
 *      synchronously inside it. Probing the app before that ends turns a
 *      legitimate first boot into a window of 502s and a FAILED run; so
 *      verify waits, bounded, for the marker — and when it never comes,
 *      prints the container's non-secret state (`containerDiagnosticsScript`)
 *      before failing. A pod waits for EVERY member the same way.
 *   4. `features.innerDocker`: the host's runtimes are PROBED before the
 *      compose is rendered; `sysbox-runc` is set when present and a WARNING
 *      is logged otherwise — never a failure (losing local-ci is better than
 *      losing the environment). NEVER for a pod member: one
 *      shared network namespace, no inner daemon — a warning, `runtime:`
 *      unset.
 *
 * THE POD (`verifyPod`, `verifySelect`): the same probes aimed at
 * the pod's shape. Traefik answers the ONE apex, and its LOADED file points
 * at the SELECTED member's default port on `dev-{user}-net-1`
 * (`apexTargetScript` — the Host probe cannot tell which container
 * answered, every member's routes name the same target). The tailnet device
 * is `net`'s: exact name, and no sshd (`net` is a pause container; every
 * member's sshd is on its own port). Every member listens on its port in
 * the shared namespace (`memberPortProbeScript`: ONE `ss -tln` inside
 * `net`, which sees every member's sockets). The `:22` front door REDIRECTs
 * to the selected member's port (`frontDoorProbeScript`). And every
 * member's `HostConfig.NetworkMode` is `container:<net's CURRENT id>`
 * (`namespaceCheckScript`): a member created against a `net` that has since
 * been recreated sits in a dead namespace — unreachable, and invisible to
 * the port probe — so it is healed ONCE with a per-service
 * `--force-recreate --no-deps` (`healMembersScript`) and re-checked.
 * `SandboxKey` is NOT populated for a joined container; `NetworkMode`
 * carries the id of the container whose namespace was joined at creation,
 * which is exactly the question.
 */

export async function verifyContainer(c: {
  spec: HostSpec;
  manifest: ResolvedManifest;
  plan: ContainerPlan;
  target: SshTarget;
  deps: VerifyDeps;
}): Promise<VerifyResult> {
  const { spec, manifest, plan, target, deps } = c;
  const warnings: string[] = [];
  const container = containerName(plan.project);

  // 0. The entrypoint finished its synchronous work (clone, hooks,
  // factory-start) — nothing below is meaningful before that.
  await awaitBootstrap({
    project: plan.project,
    containers: [container],
    target,
    deps,
  });
  warnings.push(
    ...(await collectHookWarnings({ containers: [container], target, deps })),
  );

  // 1. Traefik on the host, and its one network with the container.
  await verifyFrontNetwork({
    project: plan.project,
    container,
    target,
    deps,
  });
  const traefik = parseTraefikProbe(
    await deps.ssh.run(
      target,
      traefikProbeScript(
        plan.hostname,
        manifest.ports.find((p) => p.default)?.health ?? "/",
        traefikOrigin(spec),
      ),
      {
        log: deps.log,
      },
    ),
  );
  if (!traefik.routed)
    throw new VerifyError(
      `Traefik is not routing ${plan.hostname} → ${container} (HTTP ${traefik.code} after ${TRAEFIK_PROBE_ATTEMPTS * TRAEFIK_PROBE_DELAY_S}s). ` +
        `A 404 means no router matched the hostname (route file not loaded?); 000 means Traefik is down. See \`docker logs traefik\` above.`,
    );
  deps.log(
    `verify: Traefik routes ${plan.hostname} → ${container} (HTTP ${traefik.code})`,
  );

  // 2. Tailscale + sshd.
  const result: VerifyResult = { traefikCode: traefik.code, warnings };
  if (usesPrivateNetwork(spec)) {
    const ts = parseTailscaleProbe(
      await deps.ssh.run(target, tailscaleProbeScript(container), {
        log: deps.log,
      }),
    );
    result.tailscale = ts;
    const want = plan.tailscaleHostname ?? "";
    if (!ts.online || !ts.ip)
      throw new VerifyError(
        `${container} did not join the tailnet within ${TAILSCALE_PROBE_ATTEMPTS * TAILSCALE_PROBE_DELAY_S}s (hostname "${ts.hostname}", online ${ts.online})`,
      );
    if (want && ts.hostname !== want)
      throw new VerifyError(
        `${container} joined the tailnet as "${ts.hostname}", not "${want}" — a stale device with that name was not removed, or the manifest's access.tailscale.hostname changed`,
      );
    if (!ts.sshd)
      throw new VerifyError(
        `sshd is not listening on :22 in ${container} — the container cannot be reached over the tailnet`,
      );
    deps.log(
      `verify: tailnet device ${ts.hostname} online at ${ts.ip}; sshd listening`,
    );
    reportKeyExchange(ts, "the container", deps, warnings);
  }

  return result;
}

/** The selected member's default port and its URL on `net` — what the loaded Traefik file must name. */
function podApexTarget(
  pod: PodPlan,
  member: PodVerifyMember,
): { port: number; url: string } {
  const def = member.manifest.ports.find((p) => p.default);
  if (!def)
    throw new VerifyError(
      `pod ${pod.project}: member ${member.plan.slug} has no default port`,
    );
  return { port: def.port, url: `http://${pod.net}:${def.port}` };
}

export function selectedMember(
  pod: PodPlan,
  members: readonly PodVerifyMember[],
): PodVerifyMember {
  const m = members.find((x) => x.plan.slug === pod.selected);
  if (!m)
    throw new VerifyError(
      `pod ${pod.project}: the selected member ${pod.selected} is not among the verified members (${members.map((x) => x.plan.slug).join(", ")})`,
    );
  return m;
}

/**
 * Traefik on the host answers the apex AND its loaded file names the
 * selected member's default port on `net` — shared by `verifyPod` and
 * `verifySelect`.
 */
async function verifyApex(c: {
  spec: HostSpec;
  pod: PodPlan;
  member: PodVerifyMember;
  paths: Pick<ContainerPaths, "routes">;
  target: SshTarget;
  deps: Pick<VerifyDeps, "ssh" | "log">;
}): Promise<{ traefikCode: string; apexTarget: string }> {
  const { spec, pod, member, paths, target, deps } = c;
  const apex = podApexTarget(pod, member);
  const traefik = parseTraefikProbe(
    await deps.ssh.run(
      target,
      traefikProbeScript(
        pod.apex,
        member.manifest.ports.find((p) => p.default)?.health ?? "/",
        traefikOrigin(spec),
      ),
      { log: deps.log },
    ),
  );
  if (!traefik.routed)
    throw new VerifyError(
      `Traefik is not routing ${pod.apex} → ${apex.url} (${member.plan.slug}; HTTP ${traefik.code} after ${TRAEFIK_PROBE_ATTEMPTS * TRAEFIK_PROBE_DELAY_S}s). ` +
        `A 404 means no router matched the hostname (the pod's route file not loaded?); 000 means Traefik is down. See \`docker logs traefik\` above.`,
    );
  const targetOut = await deps.ssh.run(
    target,
    apexTargetScript(paths.routes, apex.url),
    { log: deps.log },
  );
  if (!parseApexTarget(targetOut)) {
    const urls = parseApexUrls(targetOut);
    throw new VerifyError(
      `${paths.routes} does not point ${pod.apex} at ${apex.url} (the selected member ${member.plan.slug}) — it carries ${urls.length ? urls.join(", ") : "no URL"}; the switch did not install that member's routes, or the file is stale`,
    );
  }
  deps.log(
    `verify: Traefik routes ${pod.apex} → ${apex.url} (${member.plan.slug}, HTTP ${traefik.code})`,
  );
  return { traefikCode: traefik.code, apexTarget: apex.url };
}

async function verifyFrontDoor(c: {
  pod: PodPlan;
  member: PodVerifyMember;
  target: SshTarget;
  deps: Pick<VerifyDeps, "ssh" | "log">;
}): Promise<number> {
  const { pod, member, target, deps } = c;
  const port = parseFrontDoorProbe(
    await deps.ssh.run(target, frontDoorProbeScript(pod.net), {
      log: deps.log,
    }),
  );
  if (port === undefined)
    throw new VerifyError(
      `the front door of ${pod.net} is not applied: no REDIRECT in nat chain ${FRONT_DOOR_CHAIN} — \`ssh ${pod.tailscaleHostname}\` reaches nothing (members still answer on their own ports)`,
    );
  if (port !== member.plan.sshPort)
    throw new VerifyError(
      `the front door of ${pod.net} sends :22 to :${port}, not to the selected member ${member.plan.slug} on :${member.plan.sshPort}`,
    );
  deps.log(
    `verify: front door :22 → :${port} (${member.plan.slug}) on ${pod.tailscaleHostname}`,
  );
  return port;
}

async function verifyIsolation(c: {
  pod: PodPlan;
  members: readonly PodVerifyMember[];
  target: SshTarget;
  deps: Pick<VerifyDeps, "ssh" | "log">;
}): Promise<void> {
  const { pod, members, target, deps } = c;
  const network = frontNetwork(pod.project);
  const want = [
    ...new Set([POD_FRONT_DOOR_PORT, ...members.map((m) => m.plan.sshPort)]),
  ].sort((a, b) => a - b);
  // The outbound chain is read back whenever the pod asked for one: a proxy is
  // on, or the tailnet is refused (the default).
  const proxy = podWantsEgress(members.map((m) => m.manifest));
  const wantEgress = pod.tailnet === "deny" || proxy;
  const probe = parseIsolationProbe(
    await deps.ssh.run(
      target,
      isolationProbeScript(
        pod.net,
        network,
        want,
        undefined,
        wantEgress ? { proxy } : undefined,
      ),
      { log: deps.log },
    ),
  );
  if (wantEgress) {
    const missing = ["iptables", "ip6tables"].filter((t) => {
      const e = probe.egress[t];
      return !e || !e.hook || !e.final;
    });
    if (missing.length)
      throw new VerifyError(
        `the outbound chain of ${pod.net} is not in force (${missing.join(", ")}): a process in this pod could reach ${proxy ? "any address, not only the proxy" : "the tailnet"} — the pod's image must write ${EGRESS_CHAIN} before its front door`,
      );
  }
  const open = want.filter((p) => probe.ports[p] !== true);
  const cut = Object.entries(probe.returns)
    .filter(([, ok]) => !ok)
    .map(([i]) => i);
  if (
    open.length ||
    !probe.hooked ||
    cut.length ||
    Object.keys(probe.returns).length === 0
  )
    throw new VerifyError(
      `the ssh guard of ${pod.net} is incomplete: ${[
        open.length ? `ports ${open.join(", ")} are not reset` : "",
        probe.hooked ? "" : "INPUT does not jump to it",
        cut.length ? `${cut.join(", ")} is not let through` : "",
      ]
        .filter(Boolean)
        .join(
          "; ",
        )} — an ssh port would answer on a Docker network, or the owner would be locked out`,
    );
  assertFrontEndpoints(network, pod.net, probe.endpoints);
  deps.log(
    `verify: isolation: ssh ports ${want.join(", ")} guarded${wantEgress ? ", outbound chain in force in both families" : ""}, ${network} holds ${pod.net} and ${TRAEFIK_CONTAINER} only`,
  );
}

/**
 * The host-local half of a pod's gate (provision, fleet-sync, the upgrade):
 *   1. every member is in `net`'s CURRENT namespace (heal once, re-check);
 *   2. Traefik answers the apex and its loaded file names the selected
 *      member's default port on `net`;
 *   3. `net` holds the pod's one tailnet device (exact name, no sshd);
 *   4. every member's sshd listens on its port inside the namespace;
 *   5. the `:22` front door REDIRECTs to the selected member's port.
 * The namespace check runs FIRST: a member left in a dead namespace has no
 * socket `net` can see, so the port probe would burn its window on a
 * failure the heal fixes in seconds. `composeCmd` is the pod's compose
 * invocation (lifecycle's), used only by the heal.
 */
export async function verifyPod(c: {
  spec: HostSpec;
  pod: PodPlan;
  members: readonly PodVerifyMember[];
  paths: Pick<ContainerPaths, "routes">;
  composeCmd: string;
  target: SshTarget;
  deps: VerifyDeps;
}): Promise<PodVerifyResult> {
  const { spec, pod, members, paths, composeCmd, target, deps } = c;
  const warnings: string[] = [];
  const selected = selectedMember(pod, members);
  // Every container that joins net's namespace: each member and, for a
  // `services.redis` member, its two sidecars, for a `services.s3` member
  // its store (compose service names, so the heal recreates the stray ones
  // by the same `--no-deps` path). Not the exited `s3-init` one-shot.
  const joined: { container: string; service: string }[] = [];
  // A member of its OWN namespace (`pod.isolated`) and its sidecars (which
  // join that member's) are not in net's: they are checked in their own.
  const isolatedOf = (m: PodVerifyMember) => m.plan.netns === "isolated";
  for (const m of members) {
    if (isolatedOf(m)) continue;
    joined.push({ container: m.plan.container, service: m.plan.service });
    if (m.manifest.services.redis) {
      const svc = `${m.plan.service}-${REDIS_SERVICE}`;
      joined.push({ container: `${pod.project}-${svc}-1`, service: svc });
      if (wantsRedisRest(m.manifest)) {
        const rest = `${m.plan.service}-${REDIS_REST_SERVICE}`;
        joined.push({ container: `${pod.project}-${rest}-1`, service: rest });
      }
    }
    if (m.manifest.services.s3) {
      const svc = `${m.plan.service}-${S3_SERVICE}`;
      joined.push({ container: `${pod.project}-${svc}-1`, service: svc });
    }
    for (const s of m.manifest.services.compose ?? []) {
      if (s.oneshot) continue;
      const svc = composeServiceKey(s.name, `${m.plan.service}-`);
      joined.push({ container: `${pod.project}-${svc}-1`, service: svc });
    }
  }
  const containers = joined.map((j) => j.container);
  const serviceOf = new Map(joined.map((j) => [j.container, j.service]));

  // 1. The namespace: heal once, re-check once.
  const healed = new Set<string>();
  let ns = parseNamespaceCheck(
    await deps.ssh.run(target, namespaceCheckScript(pod.net, containers), {
      log: deps.log,
    }),
  );
  if (!ns.netId)
    throw new VerifyError(
      `${pod.net} is not a container the host's daemon knows — the pod's network is down; nothing joined it`,
    );
  if (ns.stray.length) {
    const services = ns.stray.map((s) => serviceOf.get(s)!);
    const w = `pod ${pod.project}: ${ns.stray.join(", ")} not in ${pod.net}'s current namespace (${pod.net} was recreated) — recreating ${services.join(", ")}`;
    warnings.push(w);
    deps.log(`::warning::${w}`);
    await deps.ssh.run(target, healMembersScript(composeCmd, services), {
      log: deps.log,
    });
    for (const s of ns.stray) healed.add(s);
    ns = parseNamespaceCheck(
      await deps.ssh.run(target, namespaceCheckScript(pod.net, containers), {
        log: deps.log,
      }),
    );
    if (ns.stray.length)
      throw new VerifyError(
        `pod ${pod.project}: ${ns.stray.join(", ")} still not in ${pod.net}'s namespace after a recreate (${ns.members
          .filter((m) => ns.stray.includes(m.container))
          .map((m) => `${m.container}: ${m.mode || "unknown"}`)
          .join("; ")}; net ${ns.netId})`,
      );
  }
  deps.log(
    `verify: ${containers.length} container(s) in ${pod.net}'s namespace${healed.size ? ` (${[...healed].join(", ")} healed)` : ""}`,
  );

  // 1b. Every member finished its synchronous bootstrap (clone, hooks,
  // factory-start) — after the heal, since a recreated member starts over.
  // The sidecars and `net` run no hooks and write no marker.
  await awaitBootstrap({
    project: pod.project,
    containers: members.map((m) => m.plan.container),
    target,
    deps,
  });
  warnings.push(
    ...(await collectHookWarnings({
      containers: members.map((m) => m.plan.container),
      target,
      deps,
    })),
  );

  // 2. Traefik: the apex, and the file behind it.
  const apex = await verifyApex({
    spec,
    pod,
    member: selected,
    paths,
    target,
    deps,
  });

  // 3. The pod's one device — net's, and no sshd there.
  const result: PodVerifyResult = {
    traefikCode: apex.traefikCode,
    warnings,
    selected: selected.plan.slug,
    apexTarget: apex.apexTarget,
    frontDoor: 0,
    members: [],
  };
  if (usesPrivateNetwork(spec)) {
    const ts = parseTailscaleProbe(
      await deps.ssh.run(
        target,
        tailscaleProbeScript(pod.net, { requireSshd: false }),
        { log: deps.log },
      ),
    );
    result.tailscale = ts;
    if (!ts.online || !ts.ip)
      throw new VerifyError(
        `${pod.net} did not join the tailnet within ${TAILSCALE_PROBE_ATTEMPTS * TAILSCALE_PROBE_DELAY_S}s (hostname "${ts.hostname}", online ${ts.online})`,
      );
    if (ts.hostname !== pod.tailscaleHostname)
      throw new VerifyError(
        `${pod.net} joined the tailnet as "${ts.hostname}", not "${pod.tailscaleHostname}" — a stale device with that name was not removed, or the fleet's pod.tailscale.hostname changed`,
      );
    deps.log(`verify: tailnet device ${ts.hostname} online at ${ts.ip}`);
    reportKeyExchange(ts, "the pod", deps, warnings);
  }

  // 4. Every member's sshd on its port, inside the namespace.
  const ports = parseMemberPortProbe(
    await deps.ssh.run(
      target,
      memberPortProbeScript(
        pod.net,
        members
          .filter((m) => !isolatedOf(m))
          .map((m) => ({
            service: m.plan.service,
            sshPort: m.plan.sshPort,
          })),
      ),
      { log: deps.log },
    ),
  );
  // An isolated member's sshd listens in its OWN namespace: asked there.
  for (const m of members.filter(isolatedOf))
    ports.push(
      ...parseMemberPortProbe(
        await deps.ssh.run(
          target,
          memberPortProbeScript(m.plan.container, [
            { service: m.plan.service, sshPort: m.plan.sshPort },
          ]),
          { log: deps.log },
        ),
      ),
    );
  for (const m of members) {
    const probe = ports.find((p) => p.service === m.plan.service);
    result.members.push({
      slug: m.plan.slug,
      service: m.plan.service,
      container: m.plan.container,
      sshPort: m.plan.sshPort,
      listening: probe?.listening ?? false,
      netns: isolatedOf(m)
        ? "isolated"
        : healed.has(m.plan.container)
          ? "healed"
          : "joined",
    });
  }
  const dead = result.members.filter((m) => !m.listening);
  if (dead.length)
    throw new VerifyError(
      `sshd is not listening in ${pod.net}'s namespace for ${dead.map((m) => `${m.slug} (:${m.sshPort})`).join(", ")} after ${MEMBER_PORT_PROBE_ATTEMPTS * MEMBER_PORT_PROBE_DELAY_S}s — the member cannot be reached over the tailnet`,
    );
  deps.log(
    `verify: sshd listening for ${result.members.map((m) => `${m.service} :${m.sshPort}`).join(", ")}`,
  );

  // 4b. Every member's own app, not just its sshd: sshd listening only
  // proves the container booted, not that factory-start's Procfile.dev
  // stack came up inside it. A member whose default port declares no
  // `health` is skipped (nothing to probe), matching the single-container
  // path's own `ports.find(p => p.default)?.health ?? "/"` fallback — a
  // pod member's manifest always has SOME default port, but not every
  // adopter's repo declares a health path on it.
  const healthTargets: MemberHealthTarget[] = [];
  for (const m of members) {
    const def = m.manifest.ports.find((p) => p.default);
    if (def?.health) {
      healthTargets.push({
        service: m.plan.service,
        port: def.port,
        health: def.health,
      });
    }
  }
  if (healthTargets.length) {
    const sharedTargets = healthTargets.filter(
      (t) => !isolatedOf(members.find((m) => m.plan.service === t.service)!),
    );
    const health = sharedTargets.length
      ? parseMemberHealthProbe(
          await deps.ssh.run(
            target,
            memberHealthProbeScript(pod.net, sharedTargets),
            { log: deps.log },
          ),
        )
      : [];
    // An isolated member answers in its own namespace: curled from inside it.
    for (const t of healthTargets) {
      const m = members.find((mm) => mm.plan.service === t.service)!;
      if (!isolatedOf(m)) continue;
      health.push(
        ...parseMemberHealthProbe(
          await deps.ssh.run(
            target,
            memberHealthProbeScript(m.plan.container, [t]),
            { log: deps.log },
          ),
        ),
      );
    }
    for (const member of result.members) {
      const t = healthTargets.find((h) => h.service === member.service);
      if (t)
        member.healthy =
          health.find((h) => h.service === t.service)?.healthy ?? false;
    }
    const unhealthy = healthTargets.filter(
      (t) => !health.find((h) => h.service === t.service)?.healthy,
    );
    if (unhealthy.length) {
      const details = await Promise.all(
        unhealthy.map(async (t) => {
          const m = members.find((mm) => mm.plan.service === t.service)!;
          let status = "";
          try {
            status = (
              await deps.ssh.run(
                target,
                factoryStartStatusScript(m.plan.container),
                { log: deps.log },
              )
            ).trim();
          } catch {
            /* best-effort detail only */
          }
          const code =
            health.find((h) => h.service === t.service)?.code ?? "000";
          const cause = status
            ? ` (${m.plan.container}'s factory-start: ${status.split("\n")[0]})`
            : "";
          return `${t.service} (:${t.port}${t.health}, last HTTP ${code})${cause}`;
        }),
      );
      throw new VerifyError(
        `${details.join(", ")} did not answer HTTP 200 within ${MEMBER_HEALTH_PROBE_ATTEMPTS * MEMBER_HEALTH_PROBE_DELAY_S}s — the container is up and sshd is listening, but the app itself never became healthy`,
      );
    }
    deps.log(
      `verify: app health confirmed for ${healthTargets.map((t) => `${t.service} :${t.port}${t.health}`).join(", ")}`,
    );
  }

  // 4c. The posture the fleet asked for, proved as each member's developer.
  const wantTailnet = pod.tailnet === "deny";
  const wantSudo = pod.sudo === "none" || pod.sudo === "setup";
  // The host's own addresses are refused from every container whatever the
  // fleet says (the host table and the pod's network are not options), so
  // this block always runs; the proxy's positive is one allowed name.
  {
    const allowed = podEgress(
      pod.project,
      members.map((m) => m.manifest),
      { gatewayHost: undefined },
    )?.allow;
    // The name probed is the one every pod's baseline carries (`github.com`) when the list has it,
    // else the first plain name: a probe name should not change with the agents' hosts added to the list.
    const plain = (h: string) => /^[a-z0-9][a-z0-9.-]*$/.test(h);
    const proxyHost =
      allowed?.find((h) => h === "github.com") ?? allowed?.find(plain);
    const posture = parsePostureProbe(
      await deps.ssh.run(
        target,
        postureProbeScript(
          pod.net,
          members.map((m) => ({
            service: m.plan.service,
            container: m.plan.container,
            user: m.manifest.repo.user,
            ...(isolatedOf(m) ? { isolated: true as const } : {}),
          })),
          {
            tailnet: wantTailnet,
            sudo: wantSudo,
            reach: { tailnetHost: wantTailnet, proxyHost },
          },
        ),
        { log: deps.log },
      ),
    );
    if (posture.unreadable)
      throw new Error(
        `pod ${pod.project}: ${pod.net} did not answer \`docker exec\`, so the tailnet and sudo posture could not be proved`,
      );
    const open = posture.tailnet
      .filter((p) => p.result === "reachable")
      .map((p) => p.service);
    if (open.length)
      throw new VerifyError(
        `pod ${pod.project}: pod.tailnet is deny, but ${open.join(", ")} opened a new connection to the tailnet (${TAILNET_PROBE_ADDRESS}:${TAILNET_PROBE_PORT}) as its developer user — the lockdown chain in ${pod.net} is not in force (is NET_ADMIN or the owner match missing?)`,
      );
    const root = posture.sudo
      .filter((p) => p.result === "allowed")
      .map((p) => p.service);
    if (root.length)
      throw new VerifyError(
        `pod ${pod.project}: pod.sudo is ${pod.sudo}, but ${root.join(", ")} ran \`sudo -n true\` as its developer user`,
      );
    const reachable = posture.reach
      .filter((p) => p.result === "reachable")
      .map((p) => `${p.service} (${p.target})`);
    if (reachable.length)
      throw new VerifyError(
        `pod ${pod.project}: a developer user opened a new connection to the host from ${reachable.join(", ")} — the host's table or the pod's network is not keeping containers off the server's own addresses`,
      );
    const closed = posture.proxy
      .filter((p) => p.result === "closed")
      .map((p) => p.service);
    if (closed.length)
      throw new VerifyError(
        `pod ${pod.project}: ${closed.join(", ")} could not open ${proxyHost ?? "an allowed name"} through the proxy, so the refusals above prove nothing: the pod has no outbound path at all`,
      );
    for (const p of [
      ...posture.tailnet,
      ...posture.sudo,
      ...posture.reach,
    ].filter((x) => x.result === "unprobed")) {
      const w = `pod ${pod.project}: ${p.service} has no bash to probe the pod's posture with; it was not proved there`;
      warnings.push(w);
      deps.log(`::warning::${w}`);
    }
    deps.log(
      `verify: posture proved (${[wantTailnet ? "no new connection to the tailnet" : "", wantSudo ? "no sudo" : "", "no new connection to the host's own addresses", proxyHost ? `${proxyHost} still opens through the proxy` : ""].filter(Boolean).join(", ")}) for ${members.map((m) => m.plan.service).join(", ")}`,
    );
  }

  // 5. The front door.
  result.frontDoor = await verifyFrontDoor({
    pod,
    member: selected,
    target,
    deps,
  });

  // 5b. The isolation: the ssh guard holds every member's port, and nothing
  // but this pod's `net` and Traefik is on the pod's own network.
  await verifyIsolation({ pod, members, target, deps });

  // 6. The pod's host key, for the card. Never a failure: a pod without one
  // yet simply has nothing to print.
  try {
    const hostKey = parsePodHostKey(
      await deps.ssh.run(target, podHostKeyScript(pod.net), { log: deps.log }),
    );
    if (hostKey) result.hostKey = hostKey;
  } catch {
    /* best-effort */
  }
  return result;
}

export interface SelectVerifyResult {
  traefikCode: string;
  apexTarget: string;
  frontDoor: number;
  publicStatus?: number | undefined;
  warnings: string[];
}

/**
 * The runner's check after `factory-pod-select`:
 * Traefik answers the apex, the loaded file names the selected member's
 * default port on `net`, the front door sends `:22` to its sshd, and the
 * apex answers HTTP 200 at the member's `health` through the tunnel. No DNS
 * step: the union was published at provision and a switch changes nothing
 * there (the test pins zero `dns_records` calls).
 */
export async function verifySelect(c: {
  spec: HostSpec;
  pod: PodPlan;
  member: PodVerifyMember;
  paths: Pick<ContainerPaths, "routes">;
  target: SshTarget;
  deps: VerifyDeps;
}): Promise<SelectVerifyResult> {
  const { spec, pod, member, paths, target, deps } = c;
  const apex = await verifyApex({ spec, pod, member, paths, target, deps });
  const frontDoor = await verifyFrontDoor({ pod, member, target, deps });
  const result: SelectVerifyResult = {
    traefikCode: apex.traefikCode,
    apexTarget: apex.apexTarget,
    frontDoor,
    warnings: [],
  };
  await verifyPublicRoute({ spec, pod, member, result, deps });
  return result;
}
