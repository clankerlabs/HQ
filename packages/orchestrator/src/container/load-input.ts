import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import type { HostSpec } from "../schema/host.ts";
import {
  detectFileKind,
  isIsolatedEntry,
  isWorkspaceEntry,
  memberName,
  normaliseRepoUrl,
  type Fleet,
} from "../schema/fleet.ts";
import { hostSpecPath, loadHostSpec } from "../host/spec-file.ts";
import {
  defaultFetchText,
  isHostRefForm,
  type HostRefResolvers,
} from "../fleet/host-ref.ts";
import {
  parseFleetText,
  readFleet,
  resolveFleetHost,
  type FleetRead,
} from "../fleet/read.ts";
import { fleetView, isMultiHost, placementFor } from "../fleet/placement.ts";
import {
  placementTeamsFor,
  type PlacementTeamSource,
} from "../fleet/team-membership.ts";
import { expandFleet, unreachableJoinErrors } from "../fleet/discover.ts";
import {
  crossCheck,
  fleetCrossCheck,
  validateContainerFile,
} from "../validate/validate.ts";
import { planPod, podWorkspacePath, type PodPlan } from "../plan/plan.ts";
import { podPaths } from "./layout.ts";
import { resolveActor } from "./identity.ts";
import type {
  ContainerInput,
  PodInput,
  PodMemberInput,
} from "./container-input.ts";
import { resolveFleetFile } from "../fleet/fleet-file.ts";

/**
 * `orchestrator container <verb> --host <id> --user <login> [--repo factory.yml]`
 * → a `ContainerInput` (one container) or a `PodInput` (the
 * developer's pod, when the fleet file has a `pod:` block), or the
 * validation errors. Two ways to name the host:
 *
 *   --host <id>          `hosts/<id>.yml` under FACTORY_ROOT (or a path to a
 *                        .yml) — what the reusable workflow passes, because
 *                        the host owner's checkout sits beside the caller's;
 *   --host <ref>         a `host.ref` (a path or a repository reference), overriding the
 *                        manifest's;
 *   (neither)            the manifest's own `host.ref`.
 *
 * Whichever way, the SAME cross-checks as `orchestrator validate` run before any
 * verb touches a host (`validate.ts` crossCheck), so a manifest that
 * `validate` refuses can never be provisioned.
 */
export type ContainerVerb =
  | "provision"
  | "sync"
  | "teardown"
  | "purge"
  | "select";

export interface ContainerInputArgs {
  manifestPath?: string | undefined;
  host?: string | undefined;
  user?: string | undefined;
  /**
   * FLEET mode: when `manifestPath` is a `version: 1` fleet file, the
   * entry (`owner/name` or its URL) whose dev-container file describes the
   * container. The fleet supplies the ref, the access block and the host;
   * the repo's own file at that ref supplies everything else. On a POD
   * fleet it is a preference — the member to select at
   * provision, the one member to sync — and required only for `select`.
   */
  entry?: string | undefined;
  /** The verb the input is for (default `provision`): what `--entry` means on a pod fleet depends on it. */
  verb?: ContainerVerb | undefined;
  env: NodeJS.ProcessEnv;
  root: string;
  /** The GitHub/host-ref seams (tests); the CLI passes the engine's fetch. */
  resolvers?: HostRefResolvers | undefined;
  /**
   * The engine's seams for reading the teams a `place` rule names (the GitHub
   * App's stored values and the HTTP seam). A fleet whose rules name no team
   * never uses them; a team rule without them is refused.
   */
  deps?: PlacementTeamSource["deps"] | undefined;
  /** A source of installation tokens of the caller's own (tests); absent, the App stored with the first host. */
  teamOrgToken?: PlacementTeamSource["orgToken"] | undefined;
}

export type LoadedInput =
  | { ok: true; input: ContainerInput | PodInput; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

export async function loadContainerInput(
  a: ContainerInputArgs,
): Promise<LoadedInput> {
  const manifestPath = path.resolve(resolveFleetFile(a.manifestPath));
  let user: string;
  try {
    user = resolveActor(a.user, a.env);
  } catch (e) {
    return { ok: false, errors: [(e as Error).message], warnings: [] };
  }

  // The same host selection `orchestrator validate --host` makes (cli.ts): a
  // host id or a path is loaded from the tree; a ref form is resolved.
  let hostSpec: { spec: HostSpec; source: string } | undefined;
  if (a.host && !isHostRefForm(a.host)) {
    try {
      hostSpec = {
        spec: loadHostSpec(a.host, a.root),
        source: hostSpecPath(a.host, a.root),
      };
    } catch (e) {
      return { ok: false, errors: [(e as Error).message], warnings: [] };
    }
  }

  if (isFleetFile(manifestPath))
    return loadFromFleet(manifestPath, user, hostSpec, a);
  if (a.entry)
    return {
      ok: false,
      errors: [
        `--entry ${a.entry} names a fleet entry, but ${manifestPath} is not a \`version: 1\` fleet file`,
      ],
      warnings: [],
    };
  if (a.verb === "select")
    return {
      ok: false,
      errors: [
        `container select needs a pod: ${manifestPath} is not a \`version: 1\` fleet file with a \`pod:\` block`,
      ],
      warnings: [],
    };
  const report = await validateContainerFile(
    manifestPath,
    hostSpec ? { hostSpec } : a.host ? { hostRef: a.host } : {},
  );
  if (!report.ok || !report.manifest || !report.host || !report.zone)
    return {
      ok: false,
      errors: report.errors.length
        ? report.errors
        : ["the manifest validated but no host spec was resolved"],
      warnings: report.warnings,
    };
  return {
    ok: true,
    input: {
      manifest: report.manifest,
      manifestPath,
      spec: report.host,
      zone: report.zone,
      user,
    },
    warnings: report.warnings,
  };
}

function isFleetFile(p: string): boolean {
  try {
    return detectFileKind(yaml.parse(fs.readFileSync(p, "utf8"))) === "fleet";
  } catch {
    return false;
  }
}

/**
 * Fleet mode. Two shapes, decided by the fleet file:
 *
 *   no `pod:`   ONE entry, named by `--entry` — today's single-container
 *               path, byte for byte (the network calls for that repo alone,
 *               the same cross-checks a manifest gets, the origin carried);
 *   `pod:`      the developer's POD: the WHOLE fleet is read (one cached
 *               read), every enabled container entry is a candidate member,
 *               every workspace entry a clone. `--entry` is then a
 *               PREFERENCE (the member to select at provision, the one
 *               member to sync) and REQUIRED for `select`; naming a
 *               workspace is refused (it has no container); `teardown` /
 *               `purge` act on the whole pod and refuse `--entry`.
 */
async function loadFromFleet(
  fleetPath: string,
  user: string,
  hostSpec: { spec: HostSpec; source: string } | undefined,
  a: ContainerInputArgs,
): Promise<LoadedInput> {
  const parsed = parseFleetText(fs.readFileSync(fleetPath, "utf8"), fleetPath);
  if (!parsed.fleet) return { ok: false, errors: parsed.errors, warnings: [] };
  let base = parsed.fleet;
  if (isMultiHost(base)) {
    // Several hosts: the person's placement chooses the host. A host named on the
    // command line (`--host`) must be that one, so a pod is never provisioned on a
    // host the fleet did not place its owner on.
    try {
      // A team rule's membership is read here, once, before any host is opened.
      const teams = await placementTeamsFor(base, {
        deps: a.deps,
        baseDir: path.dirname(fleetPath),
        label: fleetPath,
        ...(a.resolvers ? { resolvers: { env: a.env, ...a.resolvers } } : {}),
        ...(a.teamOrgToken ? { orgToken: a.teamOrgToken } : {}),
      });
      const placed = placementFor(base, user, teams);
      if (hostSpec || a.host) {
        const one = fleetView(base, placed);
        const placedHost = await resolveFleetHost(one, {
          baseDir: path.dirname(fleetPath),
          label: fleetPath,
          ...(a.resolvers ? { resolvers: { env: a.env, ...a.resolvers } } : {}),
        });
        const chosenId = hostSpec?.spec.id ?? a.host;
        const same = hostSpec
          ? hostSpec.spec.id === placedHost.spec.id
          : a.host === one.host;
        if (!same)
          return {
            ok: false,
            errors: [
              `${fleetPath} places ${user} on host \`${placed}\` (${placedHost.spec.id}), not on \`${chosenId}\`: \`teardown\` on the old host, change \`place\`, then \`provision\` on the new one`,
            ],
            warnings: [],
          };
      }
      base = fleetView(base, placed);
    } catch (e) {
      return { ok: false, errors: [(e as Error).message], warnings: [] };
    }
  }
  let fleet =
    a.host && isHostRefForm(a.host) ? { ...base, host: a.host } : base;
  // `discover` rules become entries before an entry is looked up by name.
  if (fleet.discover?.length) {
    try {
      const expansion = await expandFleet(fleet, {
        fetchText: a.resolvers?.fetchText ?? defaultFetchText,
        env: a.env,
      });
      const doubt = unreachableJoinErrors(expansion.discovery);
      if (doubt.length) return { ok: false, errors: doubt, warnings: [] };
      fleet = expansion.fleet;
    } catch (e) {
      return { ok: false, errors: [(e as Error).message], warnings: [] };
    }
  }
  if (fleet.pod) return loadPodFromFleet(fleetPath, fleet, user, hostSpec, a);

  if (a.entry === undefined)
    return {
      ok: false,
      errors: [
        `${fleetPath} is a fleet file: name the entry to provision with --entry <owner/name>`,
      ],
      warnings: [],
    };
  const wanted = normaliseRepoUrl(a.entry);
  if (!wanted)
    return {
      ok: false,
      errors: [
        `--entry \`${a.entry}\` is not a GitHub repository (owner/name or its URL)`,
      ],
      warnings: [],
    };
  const listed = fleet.repos.find(
    (r) => normaliseRepoUrl(r.url)?.slug === wanted.slug,
  );
  if (!listed)
    return {
      ok: false,
      errors: [
        `${fleetPath} lists no entry for ${wanted.slug} (entries: ${fleet.repos.map((r) => normaliseRepoUrl(r.url)?.slug).join(", ")})`,
      ],
      warnings: [],
    };
  if (!listed.enabled)
    return {
      ok: false,
      errors: [`${fleetPath}: entry ${wanted.slug} is \`enabled: false\``],
      warnings: [],
    };
  let read;
  try {
    read = await readFleet(fleet, {
      baseDir: path.dirname(fleetPath),
      label: fleetPath,
      only: [wanted.slug],
      resolvers: { env: a.env, ...(a.resolvers ?? {}) },
      ...(hostSpec ? { host: hostSpec } : {}),
    });
  } catch (e) {
    return { ok: false, errors: [(e as Error).message], warnings: [] };
  }
  const repo = read.repos[0];
  if (!repo)
    return {
      ok: false,
      errors: [`${fleetPath}: entry ${wanted.slug} was not read`],
      warnings: [],
    };
  if (repo.devcontainer.status !== "resolved")
    return {
      ok: false,
      errors: repo.devcontainer.errors,
      warnings: repo.devcontainer.warnings,
    };
  const manifest = repo.devcontainer.manifest;
  const cc = crossCheck(manifest, read.host.spec);
  const warnings = [...repo.devcontainer.warnings, ...cc.warnings];
  if (cc.errors.length) return { ok: false, errors: cc.errors, warnings };
  return {
    ok: true,
    input: {
      manifest,
      manifestPath: fleetPath,
      spec: read.host.spec,
      zone: cc.zone,
      user,
      fleet: {
        path: fleetPath,
        slug: repo.slug,
        url: repo.url,
        ref: repo.ref,
        sha: repo.sha,
        devcontainerPath: repo.devcontainerPath,
        ...(repo.allow ? { allow: repo.allow } : {}),
      },
    },
    warnings,
  };
}

/** What an isolated member's `--entry` is told: the apex and `:22` are net's, it is not behind them. */
function isolatedEntryMessage(slug: string): string {
  return `--entry ${slug} is an isolated member (\`pod.isolated\`): it runs in its own network namespace, so the pod's apex and \`:22\` cannot point at it — reach it through the pod with a jump host (docs/fleet.md)`;
}

/** What a workspace `--entry` is told (the plan's message). */
function workspaceEntryMessage(name: string): string {
  return `--entry ${name} is a workspace entry: it has no container; it is cloned into your pod at ${podWorkspacePath(name)}`;
}

/** What `teardown`/`purge` with `--entry` are told: the pod is the unit. */
function podEntryOnDownMessage(verb: string, slug: string): string {
  return `container ${verb} --entry ${slug}: a pod is torn down as a whole — to drop one repo, remove it from the fleet and run fleet-sync`;
}

/**
 * The pod read: the whole fleet at its shas (one cached read; a single-
 * repo verb still pays for every member, because the pod compose names
 * every member), then the plan and the cross-checks `orchestrator validate`
 * runs on a pod fleet (`fleetCrossCheck` → `podCrossCheck`). Membership
 * (who the ACTOR may hold) is decided when the verb opens the host, where
 * the GitHub App's org token is minted (`pod-open.ts`); here every enabled
 * container entry is a candidate.
 */
async function loadPodFromFleet(
  fleetPath: string,
  fleet: Fleet,
  user: string,
  hostSpec: { spec: HostSpec; source: string } | undefined,
  a: ContainerInputArgs,
): Promise<LoadedInput> {
  const verb = a.verb ?? "provision";
  let entry: string | undefined;
  if (a.entry !== undefined) {
    const wanted = normaliseRepoUrl(a.entry);
    if (!wanted)
      return {
        ok: false,
        errors: [
          `--entry \`${a.entry}\` is not a GitHub repository (owner/name or its URL)`,
        ],
        warnings: [],
      };
    const listed = fleet.repos.find(
      (r) => normaliseRepoUrl(r.url)?.slug === wanted.slug,
    );
    if (!listed)
      return {
        ok: false,
        errors: [
          `${fleetPath} lists no entry for ${wanted.slug} (entries: ${fleet.repos.map((r) => normaliseRepoUrl(r.url)?.slug).join(", ")})`,
        ],
        warnings: [],
      };
    if (isWorkspaceEntry(listed))
      return {
        ok: false,
        errors: [workspaceEntryMessage(memberName(wanted.slug))],
        warnings: [],
      };
    if (!listed.enabled)
      return {
        ok: false,
        errors: [`${fleetPath}: entry ${wanted.slug} is \`enabled: false\``],
        warnings: [],
      };
    if (isIsolatedEntry(listed))
      return {
        ok: false,
        errors: [isolatedEntryMessage(wanted.slug)],
        warnings: [],
      };
    if (verb === "teardown" || verb === "purge")
      return {
        ok: false,
        errors: [podEntryOnDownMessage(verb, wanted.slug)],
        warnings: [],
      };
    entry = wanted.slug;
  } else if (verb === "select") {
    return {
      ok: false,
      errors: [
        `container select needs --entry <owner/name>: the member to make the pod's public repo (fleet ${fleetPath})`,
      ],
      warnings: [],
    };
  }

  let read: FleetRead;
  try {
    read = await readFleet(fleet, {
      baseDir: path.dirname(fleetPath),
      label: fleetPath,
      resolvers: { env: a.env, ...(a.resolvers ?? {}) },
      ...(hostSpec ? { host: hostSpec } : {}),
    });
  } catch (e) {
    return { ok: false, errors: [(e as Error).message], warnings: [] };
  }
  return podInputFromRead(read, {
    user,
    fleetPath,
    entry,
  });
}

/**
 * A pod read → the verbs' `PodInput`, after the pod cross-checks (the
 * one-namespace refusals) and the plan. Exported for the tests that build
 * a read by hand (`test/helpers/pod-read.ts`).
 */
export function podInputFromRead(
  read: FleetRead,
  o: {
    user: string;
    fleetPath: string;
    entry?: string | undefined;
  },
): LoadedInput {
  const { user, fleetPath, entry } = o;
  const warnings: string[] = [];
  const errors = fleetCrossCheck(read, warnings);
  if (errors.length) return { ok: false, errors, warnings };
  const spec = read.host.spec;
  let pod: PodPlan;
  try {
    pod = planPod(read, user, spec, { entry });
  } catch (e) {
    return { ok: false, errors: [(e as Error).message], warnings };
  }
  const paths = podPaths(spec, pod.project);
  const members: PodMemberInput[] = [];
  // Every container candidate: the running members, and the on-demand ones
  // nobody has started (they are authorised and read like a member, so a
  // later `select` or the host's record can start them).
  for (const m of [...pod.members, ...(pod.onDemand ?? [])]) {
    const r = read.repos.find((x) => x.slug === m.slug);
    if (!r || r.devcontainer.status !== "resolved")
      return {
        ok: false,
        errors: [`${fleetPath}: member ${m.slug} was not read`],
        warnings,
      };
    members.push({
      plan: m,
      manifest: r.devcontainer.manifest,
      fleet: {
        path: fleetPath,
        slug: r.slug,
        url: r.url,
        ref: r.ref,
        sha: r.sha,
        devcontainerPath: r.devcontainerPath,
        ...(r.allow ? { allow: r.allow } : {}),
      },
      paths: paths.member(m.service),
    });
  }
  return {
    ok: true,
    input: {
      kind: "pod",
      read,
      pod,
      members,
      workspaces: pod.workspaces,
      spec,
      zone: pod.zone,
      user,
      fleetPath,
      ...(entry !== undefined ? { entry } : {}),
    },
    warnings,
  };
}
