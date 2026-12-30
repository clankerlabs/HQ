import * as fs from "node:fs";
import * as path from "node:path";
import {
  isWorkspaceEntry,
  memberName,
  normaliseRepoUrl,
  type Fleet,
} from "../schema/fleet.js";
import {
  entryDir,
  gitRead,
  hqRelative,
  hqRepoDir,
  isCheckout,
  resolveHq,
  type GitRead,
  type HQ,
} from "./hq.js";
import { agentDirectories, resolveLayout, type LayoutInput } from "./layout.js";
import { parseFleetText } from "./read.js";
import { readDevcontainer } from "../devcontainer/read.js";
import { credentialsOf } from "../runtime/in-place/credentials.js";
import type { FleetList, FleetListRow } from "../schema/fleet-list.js";
import { teamOf } from "./team.js";

/**
 * `orchestrator fleet list`: the repositories of the fleet file as the HQ
 * repository sees them: where each one's checkout is, whether it is there,
 * which rules files it carries and which worker `fleet run` would start in
 * it. It reads the fleet file and the disk and nothing else: no host, no
 * GitHub, no credential. `fleet clone`, `fleet exec` and `fleet run` all
 * start from the same rows (`loadHqFleet`), so the four agree on what a
 * sibling is.
 */

/** The rules files an agent may read in a repository, in the order they are reported. */
const RULES_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

export type { FleetList };

/** One loaded HQ: the parsed fleet, where it is, and a row per entry (absolute `dir` beside the reported `path`). */
export interface HqFleet {
  fleet: Fleet;
  hq: HQ;
  rows: FleetListRow[];
}

export type HqFleetLoad =
  | { status: "ok"; value: HqFleet }
  | { status: "missing"; message: string }
  | { status: "invalid"; errors: string[] };

/**
 * The ONE line every HQ verb answers with when there is no fleet file, so
 * an agent started anywhere learns what to do next from the first command it
 * runs. Exit 2: nothing was read or changed.
 */
function noFleetMessage(given: string): string {
  const name = path.basename(given);
  const where = given === name ? "here" : `at ${given}`;
  return `no \`${name}\` ${where}: this is not an HQ yet. Use the \`setup\` skill (\`.agents/skills/setup\`) or run \`pnpm hq init fleet --help\` to make one`;
}

export function loadHqFleet(
  fleetPath: string,
  git: GitRead = gitRead,
  layoutInput: LayoutInput = {},
): HqFleetLoad {
  const abs = path.resolve(fleetPath);
  let text: string;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch {
    return { status: "missing", message: noFleetMessage(fleetPath) };
  }
  const parsed = parseFleetText(text, fleetPath);
  if (!parsed.fleet) return { status: "invalid", errors: parsed.errors };
  const fleet = parsed.fleet;
  // The layout is resolved ONCE, here, from the fleet file, the person's
  // local file, the environment and the flag; every verb reads it from the HQ.
  const resolved = resolveLayout(
    path.dirname(abs),
    fleet.workspace,
    layoutInput,
  );
  if (resolved.status === "invalid")
    return { status: "invalid", errors: resolved.errors };
  const hq = resolveHq(abs, fleet.repos, git, resolved.layout);
  const rows = fleet.repos.map((repo) => {
    const id = normaliseRepoUrl(repo.url)!;
    const dir = entryDir(hq, repo);
    const present = isCheckout(dir);
    const devcontainer = devcontainerOf(fleet, id.slug);
    return {
      name: memberName(repo.url),
      slug: id.slug,
      url: id.url,
      ref: repo.ref,
      kind: !repo.enabled
        ? ("disabled" as const)
        : isWorkspaceEntry(repo)
          ? ("workspace" as const)
          : ("container" as const),
      path: hqRelative(hq.root, dir),
      dir,
      hq: id.slug === hq.entry,
      present,
      rules: present
        ? RULES_FILES.filter((f) => fs.existsSync(path.join(dir, f)))
        : [],
      agent: fleet.agents ? (repo.agent ?? fleet.agents.default) : null,
      ...(repo.skills ? { skills: repo.skills } : {}),
      env:
        present && devcontainer !== null
          ? envOf(path.join(dir, devcontainer), {
              name: memberName(repo.url),
              url: id.url,
            })
          : null,
    };
  });
  return { status: "ok", value: { fleet, hq, rows } };
}

/** The dev-container file an entry's container is made from, relative to its checkout; null for a clone-only entry. */
export function devcontainerOf(fleet: Fleet, slug: string): string | null {
  const path = fleet.repos.find(
    (r) => normaliseRepoUrl(r.url)?.slug === slug,
  )?.devcontainer;
  return typeof path === "string" ? path : null;
}

/**
 * The env file and the secrets a checkout's dev-container file names; null without one that reads.
 * The reader wants the entry's identity and a host, which the fleet file supplies at sync time: here
 * the identity is the entry's and the host a placeholder, since only `env` is read.
 */
function envOf(
  file: string,
  repo: { name: string; url: string },
): FleetListRow["env"] {
  if (!fs.existsSync(file)) return null;
  const read = readDevcontainer(fs.readFileSync(file, "utf8"), {
    label: file,
    repo,
    hostRef: "./hosts/fleet-list.yml",
    skipEngineRange: true,
  });
  if (!read.ok) return null;
  // What a sandbox reads from its environment, swaps for a proxy or makes itself (`credentialsOf`).
  const c = credentialsOf(read.manifest, repo.name);
  return {
    file: read.manifest.env.file,
    secrets: c.secrets,
    minted: c.minted,
    // The token is the script's own: the report names what is held, never a value.
    swapped: c.swapped.map(({ token: _token, ...swap }) => swap),
  };
}

export function fleetList(loaded: HqFleet): FleetList {
  const { fleet, hq } = loaded;
  return {
    version: 1,
    hq: { repository: hq.repository, entry: hq.entry, root: hq.root },
    layout: {
      root: hq.layout.root,
      rootValue: hq.layout.rootValue,
      source: hq.layout.source,
      readable: agentDirectories(hq.root, hq.layout),
    },
    agents: fleet.agents
      ? {
          default: fleet.agents.default,
          workers: Object.keys(fleet.agents.workers),
          rules: fleet.agents.rules,
        }
      : null,
    team: teamOf(fleet),
    repos: loaded.rows,
    discover: fleet.discover?.length ?? 0,
  };
}

/** Left-aligned columns, two spaces apart, no trailing blanks. */
export function renderTable(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  return [header, ...rows]
    .map((r) =>
      r
        .map((cell, i) => cell.padEnd(widths[i]!))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

export function renderFleetList(list: FleetList): string {
  const table = renderTable(
    ["NAME", "KIND", "REF", "PATH", "CHECKED OUT", "RULES", "AGENT"],
    list.repos.map((r) => [
      r.name,
      r.hq ? `${r.kind} (hq)` : r.kind,
      r.ref,
      r.path,
      r.present ? "yes" : "no",
      r.rules.join(", ") || "-",
      r.agent ?? "-",
    ]),
  );
  const notes: string[] = [];
  const missing = list.repos.filter((r) => !r.present && r.kind !== "disabled");
  if (missing.length)
    notes.push(
      `${missing.length} not checked out (${missing.map((r) => r.name).join(", ")}): \`hq fleet clone\` fetches them`,
    );
  if (!list.hq.entry) notes.push("the HQ is not one of the fleet's entries");
  if (list.discover)
    notes.push(
      `${list.discover} discover rule(s) not expanded here (listing them needs GitHub): \`hq fleet status\` shows them`,
    );
  return [table, ...notes].join("\n");
}

/** What a verb runs in: a fleet entry's checkout, or the HQ itself when the fleet does not list it. */
export interface FleetTarget {
  /** The entry's member name (the HQ's folder name when it is not an entry): what results and files are named by. */
  name: string;
  /** Relative to the HQ: `.`, `../<name>` or whatever the layout says. */
  path: string;
  /** The same place, absolute. */
  dir: string;
  /** The entry's dev-container file, relative to `dir`; `null` for a clone-only entry and for the HQ. */
  devcontainer: string | null;
  hq: boolean;
  present: boolean;
  /** `repos[].agent`, when the entry names one. */
  agent: string | undefined;
  ref: string;
  url: string;
  kind: FleetListRow["kind"] | "hq";
}

/**
 * The checkouts a verb acts on. Without `--repos`: every enabled entry but
 * the HQ's own. With it: exactly the named ones, by member name,
 * `owner/name` or URL, compared without case; a name the fleet does not have
 * is reported in `unknown` beside the names it has. `includeHq` adds the
 * HQ either way, listed in the fleet or not.
 */
export function selectTargets(
  loaded: HqFleet,
  opts: { repos?: readonly string[] | undefined; includeHq?: boolean },
): { targets: FleetTarget[]; unknown: string[]; known: string[] } {
  const wanted = (opts.repos ?? []).map((w) => ({
    given: w,
    key: (normaliseRepoUrl(w)?.slug ?? w).toLowerCase(),
  }));
  const named = (r: FleetListRow) => wanted.some((w) => isNamed(r, w.key));
  const picked = loaded.rows.filter((r) =>
    opts.includeHq && r.hq
      ? true
      : wanted.length
        ? named(r)
        : r.kind !== "disabled" && !r.hq,
  );
  const targets: FleetTarget[] = picked.map((r) => ({
    name: r.name,
    path: r.path,
    dir: r.dir,
    devcontainer: devcontainerOf(loaded.fleet, r.slug),
    hq: r.hq,
    present: r.present,
    agent: loaded.fleet.repos.find(
      (e) => normaliseRepoUrl(e.url)?.slug === r.slug,
    )?.agent,
    ref: r.ref,
    url: r.url,
    kind: r.kind,
  }));
  if (opts.includeHq && !loaded.hq.entry)
    targets.push({
      name: path.basename(hqRepoDir(loaded.hq.root)),
      path: hqRelative(loaded.hq.root, hqRepoDir(loaded.hq.root)),
      dir: hqRepoDir(loaded.hq.root),
      devcontainer: null,
      hq: true,
      present: isCheckout(hqRepoDir(loaded.hq.root)),
      agent: undefined,
      ref: "",
      url: "",
      kind: "hq",
    });
  return {
    targets,
    unknown: wanted
      .filter((w) => !loaded.rows.some((r) => isNamed(r, w.key)))
      .map((w) => w.given),
    known: loaded.rows.map((r) => r.name),
  };
}

function isNamed(r: FleetListRow, key: string): boolean {
  return r.name === key || r.slug.toLowerCase() === key;
}
