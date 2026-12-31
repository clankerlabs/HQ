// A board's grants: who may do what, kept in the board's own table. The board() above this
// reads them (`trust.grants()`) on every request that they decide, so a revoke takes effect on
// the next request. This file holds the writes: making, changing and revoking grants, judged by
// the rule the package's `checkGrantChange` states (you cannot grant what you do not have, and
// cannot lock yourself out), and `explain`, which says what decides a channel for a principal.
import {
  type BoardBinding,
  type GrantView,
  HttpError,
  type Identity,
} from "@vercel/board";
import {
  type Access,
  checkGrantChange,
  compileAccess,
  type GrantChange,
  type Known,
  parseCan,
} from "@vercel/board/access";
import {
  addPrincipals,
  checkCan,
  checkGrant,
  type GrantContext,
  GITHUB_ISSUER,
  issuerName,
  issuersOf,
  PROJECT_ID,
  removePrincipal,
  workflowPath,
} from "./grant-rules.ts";
import { knownOf } from "./schedules.ts";
import type { Store } from "./store.ts";
import { badRequest, conflict, forbidden, notFound } from "./support.ts";
import type { GrantPrincipal, Input, Output, StoredGrant } from "./types.ts";

type Principal = Identity["principal"];
type Can = StoredGrant["can"];
/** A grant as the board keeps it, and who made or changed it last. */
interface Row {
  readonly id: number;
  readonly principals: readonly GrantPrincipal[];
  readonly can: Can;
  readonly by: string | null;
  readonly at: number | null;
}

/** The grants a board starts with: every person may do everything, projects and apps get the ordinary set. */
const STARTING: readonly Pick<Row, "id" | "principals" | "can">[] = [
  { id: 1, principals: [{ kind: "all-users" }], can: { "*": "all" } },
  {
    id: 2,
    principals: [
      {
        kind: "all-projects",
        environments: ["production", "preview", "development"],
      },
    ],
    can: { "*": ["read", "post", "react", "label", "sync"] },
  },
  {
    id: 3,
    principals: [{ kind: "all-apps" }],
    can: { "*": ["read", "post", "react", "label"] },
  },
];
const TRIES = 10;
const NO_ACCESS = compileAccess([]);
const LOCKOUT_HINT =
  "Name yourself with manage there, in a grant made before it or in the same write. Or send lockMeOut to go ahead: only someone who still manages grants there could change it then.";
/** How a refusal names the change it refuses, as a deed and as something under way. */
interface Wording {
  readonly what: string;
  readonly doing: string;
}
const wordFor = (words: string): Wording => ({ what: words, doing: words });
const NAMING_ISSUER = wordFor("naming an oidc issuer");
/** Only somebody who may do everything lets an outside issuer in: its tokens are its own word. */
const EVERYTHING = { changed: { can: { "*": "all" } } } as const satisfies Pick<
  GrantChange,
  "changed"
>;

const grantId = (id: number): string => `g${id}`;
/** The number a grant's id names: `g12` is 12; null for one that names none. */
const numberOf = (id: string): number | null =>
  /^g[1-9]\d{0,15}$/.test(id) ? Number(id.slice(1)) : null;
const storedGrant = ({
  id,
  principals,
  can,
}: Pick<Row, "id" | "principals" | "can">): StoredGrant => ({
  id: grantId(id),
  principals,
  can,
});
const grantedIssuers = (
  grants: readonly Pick<StoredGrant, "principals">[],
): string[] => [
  ...new Set(grants.flatMap(({ principals }) => issuersOf(principals))),
];

function principalView(
  principal: GrantPrincipal,
): GrantView["principals"][number] {
  switch (principal.kind) {
    case "user":
      return { ...principal, email: principal.email ?? null };
    case "project":
      return {
        ...principal,
        name: principal.name ?? null,
        environments: [...principal.environments],
        teamId: principal.teamId ?? null,
      };
    case "github":
      return { ...principal, repositoryId: principal.repositoryId ?? null };
    case "oidc":
      return {
        ...principal,
        claims: Object.fromEntries(
          Object.entries(principal.claims).map(([name, value]) => [
            name,
            typeof value === "string" ? value : [...value],
          ]),
        ),
      };
    case "all-projects":
      return { ...principal, environments: [...principal.environments] };
    case "app":
      return { ...principal, name: principal.name ?? null };
    default:
      return principal;
  }
}
const grantView = ({ id, principals, can, by, at }: Row): GrantView => ({
  id: grantId(id),
  principals: principals.map(principalView),
  can: Object.fromEntries(
    Object.entries(can).map(([pattern, grant]) => [
      pattern,
      grant === "all" ? "all" : [...grant],
    ]),
  ),
  capped: false,
  by,
  at: at === null ? null : new Date(at).toISOString(),
});

// ---- who may change grants --------------------------------------------------------------------

/** Whether `principal` is the board's owner: its local user, which a host's verifier never makes. */
const isOwner = ({ kind, id, facts }: Known): boolean =>
  kind === "person" && id.startsWith("local:user:") && facts?.issuer !== "host";
const mayList = ({ access, ...principal }: Principal): boolean =>
  access.at("manage", "*") ||
  (isOwner(principal) &&
    (principal.scope === undefined ||
      compileAccess(parseCan(principal.scope)).at("manage", "*")));
function checkMayList({ principal }: Identity, what: string): void {
  if (!mayList(principal))
    throw forbidden(`this token can't ${what}: it needs manage at *`);
}
const unreachable = (what: string): HttpError =>
  forbidden(
    `this token can't ${what}: it needs manage wherever that grant reaches`,
  );
const withoutEveryone = (grants: readonly StoredGrant[]): StoredGrant[] =>
  grants
    .map((grant) => ({
      ...grant,
      principals: grant.principals.filter(({ kind }) => kind !== "everyone"),
    }))
    .filter(({ principals }) => principals.length > 0);

/** What the caller may do, by the grants a change applies to and by those it leaves: null for an owner, whom nothing limits. */
type Standing = Pick<GrantChange, "caller" | "own" | "then"> | null;

/** Refuses a change of grants its caller may not make, or could not take back. */
function judge(
  { principal }: Identity,
  standing: Standing,
  change: Pick<GrantChange, "changed" | "revoked">,
  after: readonly StoredGrant[],
  { what, doing }: Wording,
): void {
  const refused =
    standing && checkGrantChange({ ...standing, after, ...change });
  if (!refused) return;
  const isBlind = change.revoked !== undefined && !mayList(principal);
  if (refused.reason === "admission")
    throw forbidden(
      `you can't let anyone in: everyone gets ${refused.permission} in ${refused.pattern}, which you can't`,
    );
  if (refused.reason === "lockout")
    throw conflict(
      "grant_lockout",
      `${doing} would leave you unable to manage grants ${isBlind ? "where it reaches" : `in ${refused.pattern}`}`,
      { hint: LOCKOUT_HINT },
    );
  if (isBlind) throw unreachable(what);
  throw forbidden(
    `${change.revoked ? `this token can't ${what}: it` : what} reaches ${refused.pattern}, where you can't manage grants`,
  );
}

/** The principal an explain query names, as a token of its would make it; null when it names none. */
function principalNamed(
  query: Input<"explain">,
  team: string | null,
  logins: boolean,
): Known | null {
  if (query.user !== undefined) {
    if (query.user.includes("@") && !logins)
      throw badRequest(
        `this board can't look up ${query.user}: it verifies tokens itself, so name the user by ID`,
      );
    const user = query.user.includes("@")
      ? query.user.toLowerCase()
      : query.user;
    return { id: `vercel:user:${user}`, kind: "person", handle: user };
  }
  if (query.project !== undefined) {
    if (!PROJECT_ID.test(query.project))
      throw badRequest(
        `this board can't look up the project ${query.project}: it verifies tokens itself, so name it by ID, prj_…`,
      );
    const environment = query.environment ?? "production";
    const claims = {
      project_id: query.project,
      environment,
      ...(team !== null ? { owner_id: team } : {}),
    };
    return {
      id: `vercel:project:${query.project}:${environment}`,
      kind: "deployment",
      handle: query.project,
      facts: { issuer: "vercel", iss: "", claims },
    };
  }
  if (query.github !== undefined) {
    const repository = query.github;
    const branch = `refs/heads/${query.branch ?? "main"}`;
    const claims = {
      repository,
      ref: branch,
      ...(query.workflow !== undefined
        ? {
            workflow_ref: `${repository}/${workflowPath(query.workflow)}@${branch}`,
          }
        : {}),
      ...(query.event !== undefined ? { event_name: query.event } : {}),
    };
    return {
      id: `github:repo:${repository}`,
      kind: "workflow",
      handle: repository,
      facts: { issuer: "github", iss: GITHUB_ISSUER, claims },
    };
  }
  if (query.oidc === undefined) return null;
  if (!URL.canParse(query.oidc))
    throw badRequest(`an oidc issuer is an https URL, got ${query.oidc}`);
  const claims: Record<string, string> = Object.fromEntries(
    (query.claim ?? []).map((pair) => {
      const at = pair.indexOf("=");
      if (at <= 0)
        throw badRequest(`a claim is name=value, and ${pair} isn't one`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
  return {
    id: `oidc:${issuerName(query.oidc)}:${claims.sub ?? "explain"}`,
    kind: "workflow",
    handle: claims.sub ?? "oidc",
    facts: { issuer: "oidc", iss: query.oidc, claims },
  };
}

export function createGrants({
  store,
  now,
  binding,
}: {
  readonly store: Store;
  readonly now: () => number;
  readonly binding: () => BoardBinding;
}) {
  const rows = (): Row[] =>
    store
      .rows<
        Omit<Row, "principals" | "can"> & { principals: string; can: string }
      >('select id, principals, can, by_actor as "by", at from board_grants order by id')
      .map((row) => ({
        ...row,
        principals: JSON.parse(row.principals) as GrantPrincipal[],
        can: JSON.parse(row.can) as Can,
      }));
  const insert = ({ id, principals, can, by, at }: Row): void => {
    store.rows(
      "insert into board_grants (id, principals, can, by_actor, at) values (?, ?, ?, ?, ?)",
      id,
      JSON.stringify(principals),
      JSON.stringify(can),
      by,
      at,
    );
  };
  /** Counts the writes, so that one judged on grants that changed meanwhile is judged again. */
  const version = (): number => Number(store.meta("grants_version") ?? 0);

  // The starting grants, once: a board made before any request has them, and a revoke stays revoked.
  if (store.meta("grants_seeded") === undefined) {
    for (const grant of STARTING) insert({ ...grant, by: null, at: null });
    store.setMeta("next_grant", STARTING.length + 1);
    store.setMeta("grants_seeded", 1);
  }

  /** What the caller may do on `grants`, and by its own limits alone; null for an owner nothing limits. */
  async function limitsOf(
    principal: Principal,
    grants: readonly StoredGrant[],
  ): Promise<{ caller: Access | null; own: Access | null } | null> {
    if (isOwner(principal)) {
      if (principal.scope === undefined) return null;
      const scoped = compileAccess(parseCan(principal.scope));
      return { caller: scoped, own: scoped };
    }
    const [caller, own] = await Promise.all([
      binding().accessNow(knownOf(principal), grants),
      binding().accessNow(knownOf(principal), withoutEveryone(grants)),
    ]);
    return { caller, own };
  }
  /** Where the caller stands on `before`, and with `after` where the change would leave them. */
  async function standingOf(
    { principal }: Identity,
    before: readonly StoredGrant[],
    after?: readonly StoredGrant[],
  ): Promise<Standing> {
    const limits = await limitsOf(principal, before);
    if (!limits) return null;
    const { caller, own } = limits;
    if (!caller || !own)
      throw forbidden(
        "this token can't change grants: it may do nothing on this board",
      );
    const left = after && (await limitsOf(principal, after));
    return {
      caller,
      own,
      ...(left
        ? {
            then: {
              caller: left.caller ?? NO_ACCESS,
              own: left.own ?? NO_ACCESS,
            },
          }
        : {}),
    };
  }

  /**
   * One write of the grants. `prepare` reads them, judges the change, which takes asking the board, and answers the write
   * to make; it is asked again when a grant changed in between.
   */
  async function changeGrants<T>(
    prepare: (state: readonly Row[]) => Promise<() => T>,
  ): Promise<T> {
    for (let tries = 0; tries < TRIES; tries++) {
      const seen = version();
      const write = await prepare(rows());
      const done = store.transaction(() => {
        if (version() !== seen) return null;
        const value = write();
        store.setMeta("grants_version", seen + 1);
        return { value };
      });
      if (done) return done.value;
    }
    throw new HttpError(
      503,
      "unavailable",
      "the board kept changing while it checked: try again",
    );
  }

  const contextOf = async (): Promise<Omit<GrantContext, "issuers">> => ({
    team: (await binding().project()).teamId,
    logins: binding().logins,
  });

  async function create(
    identity: Identity,
    inputs: Input<"createGrants">["grants"],
    lockMeOut = false,
  ): Promise<GrantView[]> {
    const context = await contextOf();
    return changeGrants(async (state) => {
      const before = state.map(storedGrant);
      const first = Number(store.meta("next_grant"));
      const made: StoredGrant[] = [];
      for (const [at, input] of inputs.entries())
        made.push({
          id: grantId(first + at),
          ...checkGrant(input, {
            ...context,
            issuers: grantedIssuers([...before, ...made]),
          }),
        });
      const after = [...before, ...made];
      const standing = await standingOf(
        identity,
        before,
        lockMeOut ? undefined : after,
      );
      for (const [at, grant] of made.entries()) {
        judge(
          identity,
          standing,
          { changed: grant },
          after,
          wordFor(
            made.length === 1
              ? "this grant"
              : `grant ${at + 1} of ${made.length}`,
          ),
        );
        if (issuersOf(grant.principals).length > 0)
          judge(
            identity,
            standing && { caller: standing.caller, own: standing.own },
            EVERYTHING,
            after,
            NAMING_ISSUER,
          );
      }
      return () => {
        store.setMeta("next_grant", first + made.length);
        return made.map(({ principals, can }, at) => {
          const row = {
            id: first + at,
            principals,
            can,
            by: identity.actor.id,
            at: now(),
          };
          insert(row);
          return grantView(row);
        });
      };
    });
  }

  /** What an update leaves of grant `row`, judged as the revoke of what it was and the making of what it is. */
  async function updated(
    identity: Identity,
    state: readonly Row[],
    row: Row,
    {
      add,
      remove = [],
      can: given,
      lockMeOut,
    }: Omit<Input<"updateGrant">, "id">,
    known: Omit<GrantContext, "issuers">,
  ): Promise<Row> {
    const id = grantId(row.id);
    const wording = { what: `update ${id}`, doing: `updating ${id}` };
    const before = state.map(storedGrant);
    const others = before.filter((other) => other.id !== id);
    const standing = await standingOf(identity, before);
    judge(identity, standing, { revoked: row }, others, wording);
    const context = { ...known, issuers: grantedIssuers(others) };
    let principals = row.principals;
    for (const input of remove) {
      const kept = removePrincipal(principals, input, context);
      if (kept.length === principals.length)
        throw badRequest(
          `${id} doesn't name that ${input.kind} principal`,
          "not_in_grant",
        );
      principals = kept;
    }
    principals = addPrincipals(principals, add ?? [], context);
    if (principals.length === 0)
      throw badRequest(
        `that leaves ${id} naming no one: revoke it instead`,
        "grant_empty",
      );
    const can = given === undefined ? row.can : checkCan(given);
    const after = [...others, { id, principals, can }];
    const widens = add !== undefined || given !== undefined;
    judge(
      identity,
      lockMeOut ? standing : await standingOf(identity, before, after),
      { revoked: row, ...(widens ? { changed: { can } } : {}) },
      after,
      wording,
    );
    if (
      issuersOf(
        principals.filter((principal) => !row.principals.includes(principal)),
      ).length > 0
    )
      judge(identity, standing, EVERYTHING, after, NAMING_ISSUER);
    return { id: row.id, principals, can, by: identity.actor.id, at: now() };
  }
  /** The grant `id` names, or undefined; a caller who may not list grants is not told which. */
  function find(
    { principal }: Identity,
    state: readonly Row[],
    id: string,
    what: string,
  ): Row | undefined {
    const number = numberOf(id);
    const row = state.find((grant) => grant.id === number);
    if (!row && !mayList(principal)) throw unreachable(`${what} ${id}`);
    return row;
  }

  return {
    /** What board() checks requests against: each grant as stored. */
    trust: { grants: async () => rows().map(storedGrant) },
    async list(identity: Identity): Promise<Output<"grants">> {
      checkMayList(identity, "list grants");
      return { grants: rows().map(grantView) };
    },
    create,
    async update(
      identity: Identity,
      { id, ...change }: Input<"updateGrant">,
    ): Promise<Output<"updateGrant">> {
      const context = await contextOf();
      return changeGrants(async (state) => {
        const row = find(identity, state, id, "update");
        if (!row) throw notFound(`grant not found: ${id}`, "grant_not_found");
        const next = await updated(identity, state, row, change, context);
        return () => {
          store.rows(
            "update board_grants set principals = ?, can = ?, by_actor = ?, at = ? where id = ?",
            JSON.stringify(next.principals),
            JSON.stringify(next.can),
            next.by,
            next.at,
            next.id,
          );
          return { grant: grantView(next) };
        };
      });
    },
    async revoke(
      identity: Identity,
      { id, lockMeOut }: Input<"revokeGrant">,
    ): Promise<Output<"revokeGrant">> {
      return changeGrants(
        async (state): Promise<() => Output<"revokeGrant">> => {
          const row = find(identity, state, id, "revoke");
          if (!row) return () => ({ revoked: false });
          const before = state.map(storedGrant);
          const after = before.filter((other) => other.id !== grantId(row.id));
          judge(
            identity,
            await standingOf(identity, before, lockMeOut ? undefined : after),
            { revoked: row },
            after,
            { what: `revoke ${id}`, doing: `revoking ${id}` },
          );
          return () => {
            store.rows("delete from board_grants where id = ?", row.id);
            return { revoked: true };
          };
        },
      );
    },
    /** What decides a channel for the caller, or for the principal the query names. */
    async explain(
      identity: Identity,
      query: Input<"explain">,
    ): Promise<Output<"explain">> {
      const { channel, app } = query;
      if (app !== undefined) {
        checkMayList(identity, "explain what another principal may do");
        return {
          channel,
          pattern: null,
          over: [],
          level: null,
          grants: [],
          capped: null,
          can: [],
        };
      }
      const { team, logins } = await contextOf();
      const named = principalNamed(query, team, logins);
      if (named)
        checkMayList(identity, "explain what another principal may do");
      const { pattern, over, level, grants, permissions } =
        await binding().explain(named ?? knownOf(identity.principal), channel);
      const deciding = mayList(identity.principal)
        ? new Set(grants.map(({ id }) => id))
        : new Set();
      return {
        channel,
        pattern,
        over,
        level,
        grants: rows()
          .filter(({ id }) => deciding.has(grantId(id)))
          .map(grantView),
        capped: null,
        can: permissions,
      };
    },
  };
}
