import { messageOf } from "@clankerlabs/common/core/values";
import type { TailscaleClient } from "../providers/access/tailscale.ts";
import type { FleetRead } from "../fleet/read.ts";
import { shellQuote } from "../host/converge.ts";
import { openHostStack, targetFromOutputs } from "../host/stack.ts";
import { resolveSshTarget } from "../host/ssh-target.ts";
import { planPod, type PodPlan } from "../plan/plan.ts";
import { normaliseRepoUrl } from "../schema/fleet.ts";
import type { SshTarget } from "../transport/ssh.ts";
import type { ContainerDeps } from "./deps.ts";
import { podPerDeveloperSecrets } from "./egress.ts";
import {
  actorIdentity,
  type ActorIdentity,
  authorizeAccess,
  authorizeActor,
  authorizeOffboarder,
  authorizeOffboarderFor,
  GITHUB_API,
  type GithubAccess,
} from "./identity.ts";
import {
  assertMemberAllowed,
  type PodInput,
  type PodMemberInput,
} from "./container-input.ts";
import { concurrencyKey, podPaths, type PodPaths } from "./layout.ts";
import { orgTokenSource, type OrgTokenSource } from "./org-token.ts";
import {
  containerSecretNames,
  optionalContainerSecretNames,
  resolveContainerSecrets,
} from "./secrets.ts";
import { tailscaleClient } from "./tailscale.ts";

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

export interface PodContext {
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
export function podComposeCmd(paths: PodPaths, project: string): string {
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
  const m = messageOf(e);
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
export function podMembersFor(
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
  // Over the tailnet when the host spec says so (host/ssh-target.ts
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
