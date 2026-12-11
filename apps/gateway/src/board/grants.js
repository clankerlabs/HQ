// A board's grants: who may do what, kept in the object's own table. The board() above this
// reads them (`trust.grants()`) on every request that they decide, so a revoke takes effect on
// the next request. This file holds the writes: making, changing and revoking grants, judged by
// the rule the package's `checkGrantChange` states (you cannot grant what you do not have, and
// cannot lock yourself out), and `explain`, which says what decides a channel for a principal.
import { checkGrantChange, compileAccess, parseCan, subPrefix } from "@vercel/board/access";
import { badRequest, conflict, forbidden, HttpError, notFound } from "./support.js";

/** The grants a board starts with: every person may do everything, projects and apps get the ordinary set. */
const STARTING = [
  { id: 1, principals: [{ kind: "all-users" }], can: { "*": "all" } },
  { id: 2, principals: [{ kind: "all-projects", environments: ["production", "preview", "development"] }], can: { "*": ["read", "post", "react", "label", "sync"] } },
  { id: 3, principals: [{ kind: "all-apps" }], can: { "*": ["read", "post", "react", "label"] } },
];

const PERMISSIONS = ["read", "post", "react", "label", "sync", "manage"];
const ORDER = new Map(PERMISSIONS.map((permission, index) => [permission, index]));
const SEGMENT = "[a-z0-9][a-z0-9_-]*";
const CHANNEL = new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`);
const TEAM_ENVIRONMENTS = ["production", "preview", "development"];
const PROJECT_ID = /^prj_[A-Za-z0-9]+$/;
const USER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;
const LOGIN = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9.-]{0,127}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VERCEL_ISSUER = /^https:\/\/oidc\.vercel\.com(?:\/[a-z0-9-]+)?$/;
const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
const PRINCIPALS_MAX = 32;
const CLAIMS_MAX = 32;
const VALUES_MAX = 32;
const VALUE_MAX = 1000;

const invalidGrant = (message) => badRequest(message, "invalid_grant");
const grantId = (id) => `g${id}`;
/** The number a grant's id names: `g12` is 12; null for one that names none. */
const numberOf = (id) => {
  const found = /^g([1-9]\d{0,15})$/.exec(id);
  return found ? Number(found[1]) : null;
};
const principalKey = (principal) => JSON.stringify(principal);

// ---- what a written grant may say -------------------------------------------------------------

/** A `can`: a map from channel pattern to `all` or a list of permissions, written out as stored. */
function checkCan(can) {
  if (typeof can !== "object" || can === null || Array.isArray(can)) throw invalidGrant("a grant's can is a map from channel pattern to permissions, like { 'ci/': ['read', 'post'] }");
  const entries = Object.entries(can);
  if (entries.length === 0) throw invalidGrant("a grant's can names at least one channel pattern, like { '*': ['read'] }");
  if (entries.length > 64) throw invalidGrant("a grant's can names at most 64 channel patterns");
  const out = {};
  for (const [pattern, grant] of entries.sort(([a], [b]) => (a === "*" ? -1 : b === "*" ? 1 : a.localeCompare(b)))) {
    if (pattern !== "*") {
      if (pattern.includes("*")) throw invalidGrant(`invalid channel pattern ${pattern}: write * for every channel, a channel, or a channel and its subtree (feedback/)`);
      const path = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
      if (path.length > 128 || !CHANNEL.test(path)) throw invalidGrant(`invalid channel pattern ${pattern || "(empty)"}: write *, a channel, or a channel and its subtree (feedback/)`);
    }
    if (grant === "all") {
      out[pattern] = "all";
      continue;
    }
    if (!Array.isArray(grant)) throw invalidGrant(`${pattern} takes 'all' or a list of permissions: ${PERMISSIONS.join(", ")}`);
    for (const permission of grant) if (!ORDER.has(permission)) throw invalidGrant(`unknown permission ${String(permission)} at ${pattern}: use ${PERMISSIONS.join(", ")}, or all`);
    out[pattern] = [...new Set(grant)].sort((a, b) => ORDER.get(a) - ORDER.get(b));
  }
  return out;
}

const issuerName = (iss) => {
  const url = new URL(iss);
  return `${url.host}${url.pathname.replace(/\/+$/, "")}`.replace(/[%:]/g, (char) => (char === "%" ? "%25" : "%3A"));
};
const workflowPath = (workflow) => (workflow.includes("/") ? workflow : `.github/workflows/${workflow}`);

function privateHost(host) {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name.startsWith("[") || /^\d+(\.\d+){3}$/.test(name) || /^\d+$/.test(name)) return true;
  if (!name.includes(".") || name === "localhost") return true;
  return /\.(localhost|local|internal|home|lan|corp|intranet)$/.test(name);
}

function checkIssuer(issuer, trusted) {
  let url;
  try {
    url = new URL(issuer);
  } catch {
    throw invalidGrant(`an oidc principal's issuer is an https URL, got ${issuer}`);
  }
  if (VERCEL_ISSUER.test(issuer)) throw invalidGrant("name Vercel's deployments as a project or all-projects, not as an oidc issuer");
  if (issuer === GITHUB_ISSUER) throw invalidGrant("name GitHub Actions runs as a github principal, not as an oidc issuer");
  if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password) throw invalidGrant(`an oidc principal's issuer is an https URL with no query or credentials, got ${issuer}`);
  if (privateHost(url.hostname)) throw invalidGrant(`an oidc principal's issuer is on the internet, not ${url.hostname}`);
  const name = issuerName(issuer);
  const other = trusted.find((candidate) => candidate !== issuer && /^https:/.test(candidate) && issuerName(candidate) === name);
  if (other !== undefined) throw invalidGrant(`issuers ${other} and ${issuer} name the same principals, oidc:${name}:<sub>: use ${other}`);
}

function checkClaims(issuer, given, removal) {
  const entries = typeof given === "object" && given !== null ? Object.entries(given) : [];
  if (!removal && !entries.some(([name]) => name === "sub")) throw invalidGrant(`name a sub for ${issuer}, like project_path:acme/api:*: it signs tokens for everyone it serves, and only a sub says whose a token is`);
  if (entries.length > CLAIMS_MAX) throw invalidGrant(`an oidc principal names at most ${CLAIMS_MAX} claims`);
  const claims = {};
  for (const [name, value] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    const values = typeof value === "string" ? [value] : Array.isArray(value) ? [...new Set(value)] : [];
    if (values.length === 0 || values.some((one) => typeof one !== "string" || one === "")) throw invalidGrant(`claim ${name} has no value to match: give a string, or a list of them`);
    if (values.length > VALUES_MAX || values.some((one) => one.length > VALUE_MAX)) throw invalidGrant(`claim ${name} lists at most ${VALUES_MAX} values of up to ${VALUE_MAX} characters`);
    const wild = name === "sub" && !removal ? values.find((one) => one.includes("*") && subPrefix(one) === null) : undefined;
    if (wild === "*") throw invalidGrant(`sub * is everyone ${issuer} serves: name a sub, or how one starts, like project_path:acme/api:*`);
    if (wild !== undefined) throw invalidGrant(`a sub's * goes last, right after a : or a /, like project_path:acme/api:*, got ${wild}`);
    const sorted = values.sort();
    claims[name] = sorted.length === 1 ? sorted[0] : sorted;
  }
  return claims;
}

const environmentsOf = (given) => {
  const rank = (environment) => (TEAM_ENVIRONMENTS.includes(environment) ? TEAM_ENVIRONMENTS.indexOf(environment) : TEAM_ENVIRONMENTS.length);
  return [...new Set(given)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
};

/** A principal as this board keeps it, or a 400 `invalid_grant` that says what to write. */
function checkPrincipal(input, trusted, removal = false, team = null, logins = false) {
  switch (input.kind) {
    case "user": {
      if (input.email !== undefined && input.userId !== undefined) throw invalidGrant("a user is its email or its userId, not both");
      if (input.email !== undefined && !logins) throw invalidGrant(`this board can't look up ${input.email}: it verifies tokens itself, so name the user by ID, { kind: 'user', userId }`);
      const login = (input.email ?? (logins && input.userId?.includes("@") ? input.userId : undefined))?.toLowerCase();
      if (login !== undefined) {
        if (!LOGIN.test(login)) throw invalidGrant(`a user here is the login they're known by, like ada@example.com, got ${login}`);
        return { kind: "user", userId: login };
      }
      if (input.userId === undefined || !USER_ID.test(input.userId)) throw invalidGrant("a user is its userId, letters, numbers, and ._-");
      return { kind: "user", userId: input.userId };
    }
    case "project":
      if (!PROJECT_ID.test(input.project)) throw invalidGrant(`this board can't look up the project ${input.project}: it verifies tokens itself, so name it by ID, prj_…`);
      if (removal) return { kind: "project", projectId: input.project, environments: [] };
      if (input.environments === undefined) throw invalidGrant("a project names the environments its deployments get in from, like ['production']");
      return { kind: "project", projectId: input.project, environments: environmentsOf(input.environments), ...(team !== null ? { teamId: team } : {}) };
    case "all-projects": {
      if (removal) return { kind: "all-projects", environments: [] };
      if (input.environments === undefined) throw invalidGrant("all-projects names the environments its deployments get in from, like ['production']");
      const custom = input.environments.filter((environment) => !TEAM_ENVIRONMENTS.includes(environment));
      if (custom.length > 0) throw invalidGrant(`all-projects names production, preview, or development: ${custom[0]} is one project's`);
      return { kind: "all-projects", environments: environmentsOf(input.environments) };
    }
    case "github":
      if (!REPOSITORY.test(input.repository)) throw invalidGrant(`a github principal's repository is owner/name, got ${input.repository}`);
      return {
        kind: "github",
        repository: input.repository,
        ...(input.workflow !== undefined ? { workflow: workflowPath(input.workflow) } : {}),
        ...(input.branch !== undefined ? { branch: input.branch.replace(/^refs\/heads\//, "") } : {}),
        ...(input.event !== undefined ? { event: input.event } : {}),
      };
    case "oidc":
      checkIssuer(input.issuer, trusted);
      return { kind: "oidc", issuer: input.issuer, claims: checkClaims(input.issuer, input.claims, removal) };
    case "app":
      if (!USER_ID.test(input.app)) throw invalidGrant(`an app is its client ID, letters, numbers, and ._-, got ${input.app}`);
      return { kind: "app", clientId: input.app };
    case "all-users":
    case "all-apps":
    case "everyone":
      return { kind: input.kind };
    default:
      throw invalidGrant(`${String(input.kind)} isn't a kind of principal a grant names`);
  }
}

function checkGrant(body, trusted, team, logins) {
  if (body.principals.length === 0) throw invalidGrant("a grant names at least one principal");
  if (body.principals.length > PRINCIPALS_MAX) throw invalidGrant(`a grant names at most ${PRINCIPALS_MAX} principals`);
  const seen = [...trusted];
  const checked = body.principals.map((input) => {
    const principal = checkPrincipal(input, seen, false, team, logins);
    if (principal.kind === "oidc") seen.push(principal.issuer);
    return principal;
  });
  return { principals: [...new Map(checked.map((principal) => [principalKey(principal), principal])).values()], can: checkCan(body.can) };
}

function removes(removal, principal) {
  if (removal.kind !== principal.kind) return false;
  switch (removal.kind) {
    case "user":
      return removal.userId === principal.userId;
    case "project":
      return removal.projectId === principal.projectId;
    case "github":
      return removal.repository === principal.repository && (removal.workflow === undefined || removal.workflow === principal.workflow) && (removal.branch === undefined || removal.branch === principal.branch) && (removal.event === undefined || removal.event === principal.event);
    case "oidc":
      return removal.issuer === principal.issuer && JSON.stringify(removal.claims) === JSON.stringify(principal.claims);
    case "app":
      return removal.clientId === principal.clientId;
    default:
      return true;
  }
}

function joined(added, principal) {
  if (added.kind !== principal.kind) return null;
  if (added.kind === "project" || added.kind === "all-projects") {
    if (added.kind === "project" && added.projectId !== principal.projectId) return null;
    return { ...principal, environments: environmentsOf([...principal.environments, ...added.environments]) };
  }
  return principalKey(added) === principalKey(principal) ? principal : null;
}

const grantIssuers = (grants) => [...new Set(grants.flatMap((grant) => grant.principals.flatMap((principal) => (principal.kind === "oidc" ? [principal.issuer] : []))))];

// ---- how a grant is shown ---------------------------------------------------------------------

function principalView(principal) {
  switch (principal.kind) {
    case "user":
      return { kind: "user", userId: principal.userId, email: principal.email ?? null };
    case "project":
      return { kind: "project", projectId: principal.projectId, name: principal.name ?? null, environments: [...principal.environments], teamId: principal.teamId ?? null };
    case "github":
      return { ...principal, repositoryId: principal.repositoryId ?? null };
    case "oidc":
      return { kind: "oidc", issuer: principal.issuer, claims: Object.fromEntries(Object.entries(principal.claims).map(([name, value]) => [name, typeof value === "string" ? value : [...value]])) };
    case "all-projects":
      return { kind: "all-projects", environments: [...principal.environments] };
    case "app":
      return { kind: "app", clientId: principal.clientId, name: principal.name ?? null };
    default:
      return { kind: principal.kind };
  }
}

const grantView = (row) => ({
  id: grantId(row.id),
  principals: row.principals.map(principalView),
  can: Object.fromEntries(Object.entries(row.can).map(([pattern, grant]) => [pattern, grant === "all" ? "all" : [...grant]])),
  capped: false,
  by: row.by,
  at: row.at === null ? null : new Date(row.at).toISOString(),
});
const storedGrant = (row) => ({ id: grantId(row.id), principals: row.principals, can: row.can });

// ---- who may change grants --------------------------------------------------------------------

/** Whether `principal` is the board's owner: its local user, which a host's verifier never makes. */
const isOwner = (principal) => principal.kind === "person" && principal.id.startsWith("local:user:") && principal.facts?.issuer !== "host";

function lists({ principal }) {
  if (principal.access.at("manage", "*")) return true;
  return isOwner(principal) && (principal.scope === undefined || compileAccess(parseCan(principal.scope)).at("manage", "*"));
}
function mayList(identity, what) {
  if (!lists(identity)) throw forbidden(`this token can't ${what}: it needs manage at *`);
}
const unreachable = (what) => forbidden(`this token can't ${what}: it needs manage wherever that grant reaches`);

const withoutEveryone = (grants) =>
  grants.flatMap((grant) => {
    const principals = grant.principals.filter((principal) => principal.kind !== "everyone");
    return principals.length === 0 ? [] : [{ ...grant, principals }];
  });

const NO_ACCESS = compileAccess([]);
const THIS_GRANT = { what: "this grant", doing: "this grant" };
const ISSUER = { what: "naming an oidc issuer", doing: "naming an oidc issuer" };
const namesIssuer = (principals) => principals.some((principal) => principal.kind === "oidc");

/**
 * The grants, and what is written to them. `deps.accessNow(principal, grants)` is what a stored
 * principal may do under a set of grants; `deps.explain` says which grants decide a channel;
 * `deps.team()` and `deps.logins()` say what board() knows of its team and its people.
 */
export function createGrants(seam, deps) {
  const now = deps.now;
  const rows = () =>
    seam
      .exec("select id, principals, can, by_actor as by, at from board_grants order by id")
      .map((row) => ({ id: Number(row.id), principals: JSON.parse(String(row.principals)), can: JSON.parse(String(row.can)), by: row.by ?? null, at: row.at === null ? null : Number(row.at) }));
  const meta = (key) => seam.exec("select value from board_meta where key = ?", key)[0]?.value;
  const setMeta = (key, value) => seam.exec("insert into board_meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", key, String(value));
  const version = () => Number(meta("grants_version") ?? 0);
  const bump = () => setMeta("grants_version", version() + 1);

  // The starting grants, once: a board made before any request has them, and a revoke stays revoked.
  if (meta("grants_seeded") === undefined) {
    for (const grant of STARTING) seam.exec("insert into board_grants (id, principals, can, by_actor, at) values (?, ?, ?, null, null)", grant.id, JSON.stringify(grant.principals), JSON.stringify(grant.can));
    setMeta("next_grant", STARTING.length + 1);
    setMeta("grants_seeded", 1);
  }

  const accessIn = (principal, grants) => deps.accessNow(principal, grants);

  async function changerAccess({ principal }, grants) {
    if (isOwner(principal)) {
      if (principal.scope === undefined) return null;
      const scoped = compileAccess(parseCan(principal.scope));
      return { caller: scoped, own: scoped };
    }
    const [caller, own] = await Promise.all([accessIn(principal, grants), accessIn(principal, withoutEveryone(grants))]);
    if (caller === null || own === null) throw forbidden("this token can't change grants: it may do nothing on this board");
    return { caller, own };
  }

  async function standingOf(identity, before, left) {
    const access = await changerAccess(identity, before);
    if (access === null || left === undefined) return access;
    const { principal } = identity;
    if (isOwner(principal)) return { ...access, then: access };
    const [caller, own] = await Promise.all([accessIn(principal, left), accessIn(principal, withoutEveryone(left))]);
    return { ...access, then: { caller: caller ?? NO_ACCESS, own: own ?? NO_ACCESS } };
  }

  function judge(identity, standing, change, after, { what, doing } = THIS_GRANT) {
    if (standing === null) return;
    const refused = checkGrantChange({ ...standing, after, ...change });
    if (refused?.reason === "reach") {
      if (change.revoked && !lists(identity)) throw unreachable(what);
      throw forbidden(`${change.revoked ? `this token can't ${what}: it` : what} reaches ${refused.pattern}, where you can't manage grants`);
    }
    if (refused?.reason === "lockout") {
      const where = change.revoked && !lists(identity) ? "where it reaches" : `in ${refused.pattern}`;
      throw conflict("grant_lockout", `${doing} would leave you unable to manage grants ${where}`, {
        hint: "Name yourself with manage there, in a grant made before it or in the same write. Or send lockMeOut to go ahead: only someone who still manages grants there could change it then.",
      });
    }
    if (refused) throw forbidden(`you can't let anyone in: everyone gets ${refused.permission} in ${refused.pattern}, which you can't`);
  }

  /** Runs `attempt` (an async look, then a write inside `seam.transaction`) again when a grant changed in between. */
  async function whileUnchanged(attempt) {
    for (let tries = 1; ; tries++) {
      const seen = version();
      const done = await attempt(seen);
      if (done !== AGAIN) return done;
      if (tries === 10) throw new HttpError(503, "unavailable", "the board kept changing while it checked: try again");
    }
  }
  const AGAIN = Symbol("again");
  /** Writes inside one transaction, only while the grants are still as the look found them. */
  const commit = (seen, write) =>
    seam.transaction(() => {
      if (version() !== seen) return AGAIN;
      const result = write();
      bump();
      return result;
    });

  async function create(identity, bodies, lockMeOut) {
    const team = await deps.team();
    return whileUnchanged(async (seen) => {
      const before = rows().map(storedGrant);
      const first = Number(meta("next_grant"));
      const made = [];
      for (const body of bodies) made.push({ id: grantId(first + made.length), ...checkGrant(body, grantIssuers([...before, ...made]), team, deps.logins()) });
      const after = [...before, ...made];
      const standing = await standingOf(identity, before, lockMeOut ? undefined : after);
      made.forEach((grant, at) => {
        const named = made.length === 1 ? THIS_GRANT : { what: `grant ${at + 1} of ${made.length}`, doing: `grant ${at + 1} of ${made.length}` };
        judge(identity, standing, { changed: grant }, after, named);
        if (namesIssuer(grant.principals)) judge(identity, standing && { caller: standing.caller, own: standing.own }, { changed: { can: { "*": "all" } } }, after, ISSUER);
      });
      return commit(seen, () => {
        const at = now();
        setMeta("next_grant", first + made.length);
        return made.map((grant, offset) => {
          const id = first + offset;
          seam.exec("insert into board_grants (id, principals, can, by_actor, at) values (?, ?, ?, ?, ?)", id, JSON.stringify(grant.principals), JSON.stringify(grant.can), identity.actor.id, at);
          return grantView({ id, principals: grant.principals, can: grant.can, by: identity.actor.id, at });
        });
      });
    });
  }

  async function updated(identity, state, { id, add, remove, can, lockMeOut }, team, logins) {
    const index = numberOf(id);
    const row = index === null ? undefined : state.find((grant) => grant.id === index);
    if (!row) {
      if (!lists(identity)) throw unreachable(`update ${id}`);
      throw notFound(`grant not found: ${id}`, "grant_not_found");
    }
    const before = state.map(storedGrant);
    const named = { what: `update ${id}`, doing: `updating ${id}` };
    const stored = storedGrant(row);
    const standing = await standingOf(identity, before);
    judge(identity, standing, { revoked: row }, before.filter((other) => other.id !== stored.id), named);
    const others = grantIssuers(state.filter((other) => other.id !== row.id).map(storedGrant));
    let principals = [...row.principals];
    for (const input of remove ?? []) {
      const removal = checkPrincipal(input, others, true, null, logins);
      const kept = principals.filter((principal) => !removes(removal, principal));
      if (kept.length === principals.length) throw badRequest(`${id} doesn't name that ${removal.kind} principal`, "not_in_grant");
      principals = kept;
    }
    for (const input of add ?? []) {
      const added = checkPrincipal(input, [...others, ...grantIssuers([{ principals }])], false, team, logins);
      const at = principals.findIndex((principal) => joined(added, principal) !== null);
      if (at === -1) principals.push(added);
      else principals[at] = joined(added, principals[at]);
    }
    if (principals.length === 0) throw badRequest(`that leaves ${id} naming no one: revoke it instead`, "grant_empty");
    if (principals.length > PRINCIPALS_MAX) throw invalidGrant(`a grant names at most ${PRINCIPALS_MAX} principals`);
    const next = can === undefined ? row.can : checkCan(can);
    const after = [...before.filter((other) => other.id !== stored.id), { id: stored.id, principals, can: next }];
    const left = lockMeOut ? undefined : after;
    judge(identity, await standingOf(identity, before, left), { revoked: row, ...(add !== undefined || can !== undefined ? { changed: { can: next } } : {}) }, after, named);
    if (namesIssuer(principals.filter((principal) => !row.principals.includes(principal)))) {
      judge(identity, await standingOf(identity, before), { changed: { can: { "*": "all" } } }, after, ISSUER);
    }
    return { id: row.id, principals, can: next };
  }

  return {
    /** What board() checks requests against: each grant as stored. */
    trust: { grants: async () => rows().map(storedGrant) },
    async grants(identity) {
      mayList(identity, "list grants");
      return { grants: rows().map(grantView) };
    },
    async createGrant(identity, { lockMeOut, ...body }) {
      const [grant] = await create(identity, [body], lockMeOut);
      return { grant };
    },
    async createGrants(identity, { grants, lockMeOut }) {
      return { grants: await create(identity, grants, lockMeOut) };
    },
    async updateGrant(identity, input) {
      const team = await deps.team();
      return whileUnchanged(async (seen) => {
        const change = await updated(identity, rows(), input, team, deps.logins());
        return commit(seen, () => {
          seam.exec("update board_grants set principals = ?, can = ?, by_actor = ?, at = ? where id = ?", JSON.stringify(change.principals), JSON.stringify(change.can), identity.actor.id, now(), change.id);
          return { grant: grantView(rows().find((grant) => grant.id === change.id)) };
        });
      });
    },
    async revokeGrant(identity, { id, lockMeOut }) {
      return whileUnchanged(async (seen) => {
        const state = rows();
        const at = numberOf(id);
        const row = at === null ? undefined : state.find((grant) => grant.id === at);
        if (!row) {
          if (!lists(identity)) throw unreachable(`revoke ${id}`);
          return { revoked: false };
        }
        const before = state.map(storedGrant);
        const after = before.filter((other) => other.id !== storedGrant(row).id);
        judge(identity, await standingOf(identity, before, lockMeOut ? undefined : after), { revoked: row }, after, { what: `revoke ${id}`, doing: `revoking ${id}` });
        return commit(seen, () => {
          seam.exec("delete from board_grants where id = ?", row.id);
          return { revoked: true };
        });
      });
    },
    async explain(identity, query) {
      const named = query.user !== undefined || query.project !== undefined || query.github !== undefined || query.oidc !== undefined || query.app !== undefined;
      if (named) mayList(identity, "explain what another principal may do");
      if (query.app !== undefined) return { channel: query.channel, pattern: null, over: [], level: null, grants: [], capped: null, can: [] };
      const { id, kind, handle, facts, scope } = identity.principal;
      const principal = named ? principalNamed(query, await deps.team(), deps.logins()) : { id, kind, handle, ...(facts ? { facts } : {}), ...(scope !== undefined ? { scope } : {}) };
      const decided = await deps.explain(principal, query.channel);
      const state = rows();
      const shown = lists(identity) ? decided.grants : [];
      return {
        channel: query.channel,
        pattern: decided.pattern,
        over: decided.over,
        level: decided.level,
        grants: shown.flatMap((grant) => {
          const row = state.find((found) => found.id === numberOf(grant.id));
          return row ? [grantView(row)] : [];
        }),
        capped: null,
        can: decided.permissions,
      };
    },
  };
}

/** The principal an explain query names, as a token of its would make it. */
function principalNamed(query, team, logins) {
  if (query.user !== undefined) {
    if (query.user.includes("@")) {
      if (!logins) throw badRequest(`this board can't look up ${query.user}: it verifies tokens itself, so name the user by ID`);
      const login = query.user.toLowerCase();
      return { id: `vercel:user:${login}`, kind: "person", handle: login };
    }
    return { id: `vercel:user:${query.user}`, kind: "person", handle: query.user };
  }
  if (query.project !== undefined) {
    if (!PROJECT_ID.test(query.project)) throw badRequest(`this board can't look up the project ${query.project}: it verifies tokens itself, so name it by ID, prj_…`);
    const environment = query.environment ?? "production";
    const claims = { project_id: query.project, environment, ...(team !== null ? { owner_id: team } : {}) };
    return { id: `vercel:project:${query.project}:${environment}`, kind: "deployment", handle: query.project, facts: { issuer: "vercel", iss: "", claims, ...(team !== null ? { team } : {}) } };
  }
  if (query.github !== undefined) {
    const repository = query.github;
    const claims = { repository };
    const branch = query.branch ?? "main";
    if (query.workflow !== undefined) claims.workflow_ref = `${repository}/${workflowPath(query.workflow)}@refs/heads/${branch}`;
    claims.ref = `refs/heads/${branch}`;
    if (query.event !== undefined) claims.event_name = query.event;
    return { id: `github:repo:${repository}`, kind: "workflow", handle: repository, facts: { issuer: "github", iss: GITHUB_ISSUER, claims } };
  }
  const iss = query.oidc;
  const claims = {};
  for (const pair of query.claim ?? []) {
    const at = pair.indexOf("=");
    if (at <= 0) throw badRequest(`a claim is name=value, and ${pair} isn't one`);
    claims[pair.slice(0, at)] = pair.slice(at + 1);
  }
  let name;
  try {
    name = issuerName(iss);
  } catch {
    throw badRequest(`an oidc issuer is an https URL, got ${iss}`);
  }
  return { id: `oidc:${name}:${claims.sub ?? "explain"}`, kind: "workflow", handle: claims.sub ?? "oidc", facts: { issuer: "oidc", iss, claims } };
}
