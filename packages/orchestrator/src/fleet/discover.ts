import { formatIssues } from "../issues.js";
import {
  FleetSchema,
  globMatches,
  isSha,
  normaliseRepoUrl,
  type DiscoverRule,
  type Fleet,
  type FleetRepo,
} from "../schema/fleet.js";

/**
 * Discovery (`discover:` in the fleet file): rules that LIST repositories
 * instead of naming them. The expansion happens at read time, in one place,
 * so every consumer (validate, plan, fleet sync, the container verbs, fleet
 * status) sees one list of entries; an expanded entry equals the entry a
 * person would have written by hand.
 *
 * The rules this module keeps, each one the reason a function exists:
 *
 *   - an explicit `repos[]` entry for the same repository ALWAYS wins (it is
 *     where a repository's own overrides live, `enabled: false` included);
 *   - nothing joins by topic drift: `autoJoin: plan-only` (the default)
 *     reports what a rule found and adds no entry; `join` adds them;
 *   - a listing that fails (a 404, a 5xx, a redirect, a body that is not a
 *     repository list, an empty page) is `unreachable`, and NEVER removes
 *     anything: the members a previous record already holds from that
 *     organisation are carried forward (`retain`), as an ApplicationSet
 *     does not delete the applications of a generator that errored;
 *   - the order is stable: explicit entries in file order, then each rule's
 *     repositories by name — and the ssh ports ride the pod's ledger, so a
 *     repository appearing in the middle moves nobody (`allocateSshPorts`).
 */

export type EntrySource = "explicit" | "discovered";

/** One repository a rule found. */
export interface DiscoveredRepo {
  slug: string;
  url: string;
  /** The ref the entry is read at. */
  ref: string;
  /** Why it is not an entry (`excluded`, `explicit`, `duplicate`, `pending`), absent when it joined. */
  skipped?: "excluded" | "explicit" | "duplicate" | "pending";
}

export interface DiscoveryRuleReport {
  /** Index into `discover[]`. */
  rule: number;
  org: string;
  topic?: string | undefined;
  autoJoin: "plan-only" | "join";
  status: "ok" | "unreachable";
  /** Why `unreachable` — the failure, never a credential. */
  reason?: string;
  /** Repositories of the listing that matched the topic (before exclude / overrides). */
  listed: number;
  /** Slugs that became entries. */
  joined: string[];
  /** Slugs a `plan-only` rule found: shown, not joined. */
  pending: string[];
  /** Slugs `exclude` removed. */
  excluded: string[];
  /** Slugs an explicit entry (or an earlier rule) already holds. */
  overridden: string[];
  /** Unreachable only: members carried forward from the previous record. */
  retained: string[];
  /** Everything found, with its ref — what `validate`/`plan` list. */
  found: DiscoveredRepo[];
}

/** A member a previous pod record holds: what `retain` carries forward when a listing fails. */
export interface RetainedMember {
  slug: string;
  url: string;
  /** The sha the member was last converged at — the entry is pinned there. */
  sha: string;
  /** `""` for a workspace clone. */
  devcontainerPath: string;
  kind: "container" | "workspace";
}

export interface FleetExpansion {
  /** The fleet with every joined entry in `repos` and no `discover` — what every consumer reads. */
  fleet: Fleet;
  /** `slug → source` for every entry of `fleet.repos`. */
  sources: Map<string, EntrySource>;
  /** Slugs carried forward from the previous record (their listing was unreachable). */
  retained: Set<string>;
  discovery: DiscoveryRuleReport[];
}

type FetchText = (
  url: string,
  headers: Record<string, string>,
) => Promise<string>;

const PER_PAGE = 100;
const MAX_PAGES = 20;

interface ListedRepo {
  name: string;
  fullName: string;
  topics: string[];
  defaultBranch: string | undefined;
}

/** The listing request: `GET /orgs/{org}/repos` (a user account answers `/users/{org}/repos`). */
function listRequest(
  kind: "orgs" | "users",
  org: string,
  page: number,
  env: NodeJS.ProcessEnv,
): { url: string; headers: Record<string, string> } {
  const url = `https://api.github.com/${kind}/${encodeURIComponent(org)}/repos?per_page=${PER_PAGE}&page=${page}&type=all`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = env.FACTORY_GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return { url, headers };
}

function parsePage(text: string, org: string): ListedRepo[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the answer is not JSON");
  }
  if (!Array.isArray(raw))
    throw new Error("the answer is not a repository list");
  const out: ListedRepo[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null)
      throw new Error("the answer is not a repository list");
    const o = item as Record<string, unknown>;
    if (typeof o.name !== "string")
      throw new Error("a listed item has no name");
    if (o.archived === true || o.disabled === true) continue;
    const fullName =
      typeof o.full_name === "string" ? o.full_name : `${org}/${o.name}`;
    out.push({
      name: o.name,
      fullName,
      topics: Array.isArray(o.topics)
        ? o.topics.filter((t): t is string => typeof t === "string")
        : [],
      defaultBranch:
        typeof o.default_branch === "string" && o.default_branch
          ? o.default_branch
          : undefined,
    });
  }
  return out;
}

/** Pages of one listing; throws on anything but a clean answer. Archived / disabled repositories are dropped. */
async function listOrg(
  org: string,
  opts: { fetchText: FetchText; env: NodeJS.ProcessEnv },
): Promise<{ repos: ListedRepo[]; total: number }> {
  let kind: "orgs" | "users" = "orgs";
  const repos: ListedRepo[] = [];
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const req = listRequest(kind, org, page, opts.env);
    let text: string;
    try {
      text = await opts.fetchText(req.url, req.headers);
    } catch (e) {
      // A user account is not an organisation: the first page alone retries
      // on the users endpoint; a later failure is a failure.
      if (
        page === 1 &&
        kind === "orgs" &&
        /HTTP 404/.test((e as Error).message)
      ) {
        kind = "users";
        const alt = listRequest(kind, org, page, opts.env);
        text = await opts.fetchText(alt.url, alt.headers);
      } else throw e;
    }
    const before = repos.length;
    const batch = parsePage(text, org);
    // Count the RAW page for the end-of-listing test (archived ones are dropped above).
    const rawCount = (JSON.parse(text) as unknown[]).length;
    total += rawCount;
    repos.push(...batch);
    if (page === 1 && rawCount === 0) throw new Error("the listing is empty");
    if (rawCount < PER_PAGE) return { repos, total };
    if (repos.length < before) break;
  }
  throw new Error(
    `the listing runs past ${MAX_PAGES * PER_PAGE} repositories — narrow it with \`topic\``,
  );
}

function excludedBy(rule: DiscoverRule, name: string, slug: string): boolean {
  return rule.exclude.some((g) => globMatches(g, name) || globMatches(g, slug));
}

function entryFor(
  rule: DiscoverRule,
  url: string,
  ref: string,
  overrides: Partial<Pick<FleetRepo, "devcontainer" | "pod">> = {},
): FleetRepo {
  return {
    url,
    ref,
    devcontainer: overrides.devcontainer ?? rule.devcontainer,
    access: rule.access,
    ...(rule.allow ? { allow: rule.allow } : {}),
    enabled: rule.enabled,
    ...((overrides.pod ?? rule.pod) ? { pod: overrides.pod ?? rule.pod! } : {}),
    ...(rule.owner ? { owner: rule.owner } : {}),
  };
}

/**
 * Expands a fleet's `discover` rules. A fleet without rules is returned
 * as-is (same object), so a rule-less fleet reads byte for byte as before.
 * The expanded fleet is validated again as a whole (duplicate ssh ports,
 * `pod.maxMembers`, `pod.default`) — a rule that makes the fleet invalid is
 * an error naming it.
 */
export async function expandFleet(
  fleet: Fleet,
  opts: {
    fetchText: FetchText;
    env: NodeJS.ProcessEnv;
    /** Members a previous record holds — carried forward for a rule whose listing is unreachable. */
    retain?: readonly RetainedMember[] | undefined;
  },
): Promise<FleetExpansion> {
  const sources = new Map<string, EntrySource>();
  for (const r of fleet.repos)
    sources.set(normaliseRepoUrl(r.url)!.slug, "explicit");
  const rules = fleet.discover ?? [];
  if (rules.length === 0)
    return { fleet, sources, retained: new Set(), discovery: [] };

  const explicit = new Set([...sources.keys()].map((s) => s.toLowerCase()));
  const taken = new Set(explicit);
  const added: FleetRepo[] = [];
  const retained = new Set<string>();
  const discovery: DiscoveryRuleReport[] = [];

  for (const [index, rule] of rules.entries()) {
    const report: DiscoveryRuleReport = {
      rule: index,
      org: rule.org,
      ...(rule.topic ? { topic: rule.topic } : {}),
      autoJoin: rule.autoJoin,
      status: "ok",
      listed: 0,
      joined: [],
      pending: [],
      excluded: [],
      overridden: [],
      retained: [],
      found: [],
    };
    discovery.push(report);
    let listing: { repos: ListedRepo[] };
    try {
      listing = await listOrg(rule.org, opts);
    } catch (e) {
      report.status = "unreachable";
      report.reason = (e as Error).message;
      // Never a teardown on a failed listing: what this rule already
      // brought into a pod stays (join only — a plan-only rule brought none).
      if (rule.autoJoin === "join") {
        for (const m of opts.retain ?? []) {
          const id = normaliseRepoUrl(m.url);
          if (!id || id.owner.toLowerCase() !== rule.org.toLowerCase())
            continue;
          const key = id.slug.toLowerCase();
          if (taken.has(key)) continue;
          taken.add(key);
          retained.add(id.slug);
          report.retained.push(id.slug);
          added.push(
            entryFor(rule, id.url, isSha(m.sha) ? m.sha : "main", {
              devcontainer:
                m.kind === "workspace" || !m.devcontainerPath
                  ? false
                  : m.devcontainerPath,
            }),
          );
        }
      }
      continue;
    }

    const matching = listing.repos
      .filter(
        (r) =>
          !rule.topic ||
          r.topics.some((t) => t.toLowerCase() === rule.topic!.toLowerCase()),
      )
      .map((r) => {
        const id = normaliseRepoUrl(r.fullName);
        return id ? { ...r, id } : null;
      })
      .filter(
        (
          r,
        ): r is ListedRepo & {
          id: NonNullable<ReturnType<typeof normaliseRepoUrl>>;
        } => r !== null,
      )
      .sort((a, b) =>
        a.name.toLowerCase() < b.name.toLowerCase()
          ? -1
          : a.name.toLowerCase() > b.name.toLowerCase()
            ? 1
            : 0,
      );
    report.listed = matching.length;
    for (const r of matching) {
      const ref = rule.ref ?? r.defaultBranch ?? "main";
      const base = { slug: r.id.slug, url: r.id.url, ref };
      const key = r.id.slug.toLowerCase();
      if (excludedBy(rule, r.name, r.id.slug)) {
        report.excluded.push(r.id.slug);
        report.found.push({ ...base, skipped: "excluded" });
      } else if (explicit.has(key)) {
        report.overridden.push(r.id.slug);
        report.found.push({ ...base, skipped: "explicit" });
      } else if (taken.has(key)) {
        report.overridden.push(r.id.slug);
        report.found.push({ ...base, skipped: "duplicate" });
      } else if (rule.autoJoin === "plan-only") {
        taken.add(key);
        report.pending.push(r.id.slug);
        report.found.push({ ...base, skipped: "pending" });
      } else {
        taken.add(key);
        report.joined.push(r.id.slug);
        report.found.push(base);
        added.push(entryFor(rule, r.id.url, ref));
      }
    }
  }

  for (const e of added)
    sources.set(normaliseRepoUrl(e.url)!.slug, "discovered");
  const { discover: _rules, ...rest } = fleet;
  void _rules;
  const expanded = { ...rest, repos: [...fleet.repos, ...added] } as Fleet;
  // The whole fleet again: ssh-port collisions, `maxMembers`, `pod.default`
  // and the rest are rules over the ENTRIES, which only exist now.
  // (No entry at all — every rule plan-only or unreachable with nothing to
  // keep — is a valid state to REPORT; the verbs that need members say so.)
  if (expanded.repos.length === 0)
    return { fleet: expanded, sources, retained, discovery };
  const check = FleetSchema.safeParse(expanded);
  if (!check.success)
    throw new Error(
      `the fleet with its \`discover\` rules expanded is invalid:\n${formatIssues(check.error.issues)}`,
    );
  return {
    fleet: check.data,
    sources,
    retained,
    discovery,
  };
}

export interface FleetEntry {
  repo: FleetRepo;
  source: EntrySource;
}

/**
 * Every entry of a fleet file as the verbs that only need the LIST (not the
 * devcontainer files) see it: the explicit `repos:` in file order, then each
 * rule's joined repositories, plus the repositories a `plan-only` rule found
 * (`pending`: shown, never an entry) and one report per rule. An unreachable
 * rule is a report with `status: "unreachable"` and removes nothing — the
 * caller says so, it never drops the rule silently. `fleet bump` and
 * `doctor --fleet` read through this, so they agree with `fleet status`.
 */
export async function fleetEntries(
  fleet: Fleet,
  opts: { fetchText: FetchText; env: NodeJS.ProcessEnv },
): Promise<{
  entries: FleetEntry[];
  pending: DiscoveredRepo[];
  discovery: DiscoveryRuleReport[];
}> {
  const expansion = await expandFleet(fleet, opts);
  return {
    entries: expansion.fleet.repos.map((repo) => ({
      repo,
      source:
        expansion.sources.get(normaliseRepoUrl(repo.url)!.slug) ?? "explicit",
    })),
    pending: expansion.discovery.flatMap((d) =>
      d.found.filter((f) => f.skipped === "pending"),
    ),
    discovery: expansion.discovery,
  };
}

/** The one-line summary of a rule's expansion — what `validate`, `plan` and `fleet status` print. */
export function renderDiscoveryLine(d: DiscoveryRuleReport): string {
  const what = `${d.org}${d.topic ? ` topic ${d.topic}` : ""}`;
  if (d.status === "unreachable")
    return `discover ${what}: UNREACHABLE (${d.reason ?? "no answer"}) — nothing removed${d.retained.length ? `; kept ${d.retained.join(", ")}` : ""}`;
  const parts = [`${d.listed} found`];
  if (d.joined.length) parts.push(`${d.joined.length} joined`);
  if (d.pending.length)
    parts.push(`${d.pending.length} pending (autoJoin: plan-only)`);
  if (d.excluded.length) parts.push(`${d.excluded.length} excluded`);
  if (d.overridden.length) parts.push(`${d.overridden.length} already listed`);
  return `discover ${what}: ${parts.join(", ")}`;
}

/**
 * The refusal for a verb that cannot carry a previous record forward (a
 * developer's `provision`, a host converge): a `join` rule whose listing is
 * unreachable would otherwise shrink the pod or the gateway's admission.
 * Empty when nothing is in doubt.
 */
export function unreachableJoinErrors(
  discovery: readonly DiscoveryRuleReport[],
): string[] {
  return discovery
    .filter((d) => d.status === "unreachable" && d.autoJoin === "join")
    .map(
      (d) =>
        `${renderDiscoveryLine(d)} — repositories it brought in cannot be confirmed, so this run stops rather than drop them; retry once the listing answers (\`orchestrator fleet sync\` keeps them meanwhile)`,
    );
}
