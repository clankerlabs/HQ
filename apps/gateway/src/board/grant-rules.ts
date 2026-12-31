// What a written grant may say: whom it names and what it lets them do, checked and written out as the board keeps it.
import { type Permission, subPrefix } from "@vercel/board/access";
import type { HttpError } from "@vercel/board";
import { badRequest } from "./support.ts";
import type { GrantPrincipal, Input, StoredGrant } from "./types.ts";

type GrantInput = Input<"createGrant">;
type PrincipalInput = GrantInput["principals"][number];
type OidcPrincipal = Extract<GrantPrincipal, { kind: "oidc" }>;
type Claims = OidcPrincipal["claims"];

/** What this board knows that a grant is checked with. */
export interface GrantContext {
  /** The issuers the board's other grants name: no two of them may name the same principals. */
  readonly issuers: readonly string[];
  readonly team: string | null;
  /** Whether people are named here by the login they sign in with. */
  readonly logins: boolean;
}

const PERMISSIONS = [
  "read",
  "post",
  "react",
  "label",
  "sync",
  "manage",
] as const satisfies readonly Permission[];
const ENVIRONMENTS = ["production", "preview", "development"];
const CHANNEL = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
export const PROJECT_ID = /^prj_[A-Za-z0-9]+$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;
const LOGIN = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9.-]{0,127}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VERCEL_ISSUER = /^https:\/\/oidc\.vercel\.com(?:\/[a-z0-9-]+)?$/;
export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
const PRIVATE_NAME = /\.(localhost|local|internal|home|lan|corp|intranet)$/;
const PRINCIPALS_MAX = 32;
const PATTERNS_MAX = 64;
const CLAIMS_MAX = 32;
const VALUES_MAX = 32;
const VALUE_MAX = 1000;

const invalidGrant = (message: string): HttpError =>
  badRequest(message, "invalid_grant");
const isPermission = (value: string): value is Permission =>
  (PERMISSIONS as readonly string[]).includes(value);
const byRank =
  (order: readonly string[]) =>
  (a: string, b: string): number => {
    const rank = (value: string): number =>
      order.includes(value) ? order.indexOf(value) : order.length;
    return rank(a) - rank(b) || a.localeCompare(b);
  };
const byPattern = byRank(["*"]);
const environmentsOf = (given: readonly string[]): string[] =>
  [...new Set(given)].sort(byRank(ENVIRONMENTS));

/** A `can`: a map from channel pattern to `all` or a list of permissions, written out as stored. */
export function checkCan(can: GrantInput["can"]): StoredGrant["can"] {
  const entries = Object.entries(can);
  if (entries.length === 0)
    throw invalidGrant(
      "a grant's can names at least one channel pattern, like { '*': ['read'] }",
    );
  if (entries.length > PATTERNS_MAX)
    throw invalidGrant(
      `a grant's can names at most ${PATTERNS_MAX} channel patterns`,
    );
  const checked = entries
    .sort(([a], [b]) => byPattern(a, b))
    .map(([pattern, grant]): [string, StoredGrant["can"][string]] => {
      if (pattern !== "*") {
        if (pattern.includes("*"))
          throw invalidGrant(
            `invalid channel pattern ${pattern}: write * for every channel, a channel, or a channel and its subtree (feedback/)`,
          );
        const path = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
        if (path.length > 128 || !CHANNEL.test(path))
          throw invalidGrant(
            `invalid channel pattern ${pattern || "(empty)"}: write *, a channel, or a channel and its subtree (feedback/)`,
          );
      }
      if (grant === "all") return [pattern, "all"];
      const unknown = grant.find((permission) => !isPermission(permission));
      if (unknown !== undefined)
        throw invalidGrant(
          `unknown permission ${unknown} at ${pattern}: use ${PERMISSIONS.join(", ")}, or all`,
        );
      return [
        pattern,
        PERMISSIONS.filter((permission) => grant.includes(permission)),
      ];
    });
  return Object.fromEntries(checked);
}

/** An issuer as the ids of its principals name it. */
export function issuerName(issuer: string): string {
  const { host, pathname } = new URL(issuer);
  return `${host}${pathname.replace(/\/+$/, "")}`
    .replaceAll("%", "%25")
    .replaceAll(":", "%3A");
}
export const workflowPath = (workflow: string): string =>
  workflow.includes("/") ? workflow : `.github/workflows/${workflow}`;

function isPrivateHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return (
    name.startsWith("[") ||
    /^\d+(\.\d+){3}$/.test(name) ||
    !name.includes(".") ||
    PRIVATE_NAME.test(name)
  );
}
function checkIssuer(issuer: string, known: readonly string[]): void {
  if (VERCEL_ISSUER.test(issuer))
    throw invalidGrant(
      "name Vercel's deployments as a project or all-projects, not as an oidc issuer",
    );
  if (issuer === GITHUB_ISSUER)
    throw invalidGrant(
      "name GitHub Actions runs as a github principal, not as an oidc issuer",
    );
  const url = URL.parse(issuer);
  if (!url)
    throw invalidGrant(
      `an oidc principal's issuer is an https URL, got ${issuer}`,
    );
  if (
    url.protocol !== "https:" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw invalidGrant(
      `an oidc principal's issuer is an https URL with no query or credentials, got ${issuer}`,
    );
  if (isPrivateHost(url.hostname))
    throw invalidGrant(
      `an oidc principal's issuer is on the internet, not ${url.hostname}`,
    );
  const name = issuerName(issuer);
  const other = known.find(
    (candidate) => candidate !== issuer && issuerName(candidate) === name,
  );
  if (other !== undefined)
    throw invalidGrant(
      `issuers ${other} and ${issuer} name the same principals, oidc:${name}:<sub>: use ${other}`,
    );
}

/** Claims as the board keeps them, by name, each with its values in order: one alone, or a list. */
function claimsOf(
  given: Extract<PrincipalInput, { kind: "oidc" }>["claims"],
): Claims {
  const entries = Object.entries(given).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length > CLAIMS_MAX)
    throw invalidGrant(`an oidc principal names at most ${CLAIMS_MAX} claims`);
  return Object.fromEntries(
    entries.map(([name, value]) => {
      const values = [...new Set([value].flat())].sort();
      const [only] = values;
      if (only === undefined || values.includes(""))
        throw invalidGrant(
          `claim ${name} has no value to match: give a string, or a list of them`,
        );
      if (
        values.length > VALUES_MAX ||
        values.some((one) => one.length > VALUE_MAX)
      )
        throw invalidGrant(
          `claim ${name} lists at most ${VALUES_MAX} values of up to ${VALUE_MAX} characters`,
        );
      return [name, values.length === 1 ? only : values];
    }),
  );
}
function checkSubject(issuer: string, { sub }: Claims): void {
  if (sub === undefined)
    throw invalidGrant(
      `name a sub for ${issuer}, like project_path:acme/api:*: it signs tokens for everyone it serves, and only a sub says whose a token is`,
    );
  const wild = [sub]
    .flat()
    .find((one) => one.includes("*") && subPrefix(one) === null);
  if (wild === "*")
    throw invalidGrant(
      `sub * is everyone ${issuer} serves: name a sub, or how one starts, like project_path:acme/api:*`,
    );
  if (wild !== undefined)
    throw invalidGrant(
      `a sub's * goes last, right after a : or a /, like project_path:acme/api:*, got ${wild}`,
    );
}

function userOf(
  { email, userId }: Extract<PrincipalInput, { kind: "user" }>,
  logins: boolean,
): GrantPrincipal {
  if (email !== undefined && userId !== undefined)
    throw invalidGrant("a user is its email or its userId, not both");
  if (email !== undefined && !logins)
    throw invalidGrant(
      `this board can't look up ${email}: it verifies tokens itself, so name the user by ID, { kind: 'user', userId }`,
    );
  const login = (
    email ?? (logins && userId?.includes("@") ? userId : undefined)
  )?.toLowerCase();
  if (login !== undefined && !LOGIN.test(login))
    throw invalidGrant(
      `a user here is the login they're known by, like ada@example.com, got ${login}`,
    );
  if (login !== undefined) return { kind: "user", userId: login };
  if (userId === undefined || !ID.test(userId))
    throw invalidGrant("a user is its userId, letters, numbers, and ._-");
  return { kind: "user", userId };
}

/** Whom a grant names, as this board keeps it, whatever else it would need to be granted something. */
function principalOf(
  input: PrincipalInput,
  { team, logins }: GrantContext,
): GrantPrincipal {
  switch (input.kind) {
    case "user":
      return userOf(input, logins);
    case "project":
      if (!PROJECT_ID.test(input.project))
        throw invalidGrant(
          `this board can't look up the project ${input.project}: it verifies tokens itself, so name it by ID, prj_…`,
        );
      return {
        kind: "project",
        projectId: input.project,
        environments: environmentsOf(input.environments ?? []),
        ...(team !== null ? { teamId: team } : {}),
      };
    case "all-projects":
      return {
        kind: "all-projects",
        environments: environmentsOf(input.environments ?? []),
      };
    case "github": {
      const { repository, workflow, branch, event } = input;
      if (!REPOSITORY.test(repository))
        throw invalidGrant(
          `a github principal's repository is owner/name, got ${repository}`,
        );
      return {
        kind: "github",
        repository,
        ...(workflow !== undefined ? { workflow: workflowPath(workflow) } : {}),
        ...(branch !== undefined
          ? { branch: branch.replace(/^refs\/heads\//, "") }
          : {}),
        ...(event !== undefined ? { event } : {}),
      };
    }
    case "oidc":
      return {
        kind: "oidc",
        issuer: input.issuer,
        claims: claimsOf(input.claims),
      };
    case "app":
      if (!ID.test(input.app))
        throw invalidGrant(
          `an app is its client ID, letters, numbers, and ._-, got ${input.app}`,
        );
      return { kind: "app", clientId: input.app };
    case "all-users":
    case "all-apps":
    case "everyone":
      return { kind: input.kind };
  }
}
/** A principal a grant may let in, or a 400 `invalid_grant` that says what to write. */
function checkPrincipal(
  input: PrincipalInput,
  context: GrantContext,
): GrantPrincipal {
  const principal = principalOf(input, context);
  if (principal.kind === "oidc") {
    checkIssuer(principal.issuer, context.issuers);
    checkSubject(principal.issuer, principal.claims);
  }
  if (
    (input.kind === "project" || input.kind === "all-projects") &&
    input.environments === undefined
  ) {
    throw invalidGrant(
      `${input.kind === "project" ? "a project" : "all-projects"} names the environments its deployments get in from, like ['production']`,
    );
  }
  if (principal.kind === "all-projects") {
    const custom = principal.environments.find(
      (environment) => !ENVIRONMENTS.includes(environment),
    );
    if (custom !== undefined)
      throw invalidGrant(
        `all-projects names production, preview, or development: ${custom} is one project's`,
      );
  }
  return principal;
}

export const issuersOf = (principals: readonly GrantPrincipal[]): string[] =>
  principals.flatMap((principal) =>
    principal.kind === "oidc" ? [principal.issuer] : [],
  );

/** `principals` with `added` among them: one that is there already takes on the environments the new one names. */
function withPrincipal(
  principals: readonly GrantPrincipal[],
  added: GrantPrincipal,
): GrantPrincipal[] {
  const isSame = (principal: GrantPrincipal): boolean => {
    if (added.kind === "project")
      return (
        principal.kind === "project" && principal.projectId === added.projectId
      );
    return added.kind === "all-projects"
      ? principal.kind === "all-projects"
      : JSON.stringify(principal) === JSON.stringify(added);
  };
  if (!principals.some(isSame)) return [...principals, added];
  if (!("environments" in added)) return [...principals];
  return principals.map((principal) =>
    isSame(principal) && "environments" in principal
      ? {
          ...principal,
          environments: environmentsOf([
            ...principal.environments,
            ...added.environments,
          ]),
        }
      : principal,
  );
}
/** `principals` and the ones `inputs` name, each checked against those before it. */
export function addPrincipals(
  principals: readonly GrantPrincipal[],
  inputs: readonly PrincipalInput[],
  context: GrantContext,
): GrantPrincipal[] {
  const all = inputs.reduce<readonly GrantPrincipal[]>(
    (named, input) =>
      withPrincipal(
        named,
        checkPrincipal(input, {
          ...context,
          issuers: [...context.issuers, ...issuersOf(named)],
        }),
      ),
    principals,
  );
  if (all.length > PRINCIPALS_MAX)
    throw invalidGrant(`a grant names at most ${PRINCIPALS_MAX} principals`);
  return [...all];
}
/** `principals` without the one `input` names, whatever its environments; what it leaves out of a repository's runs matches any. */
export function removePrincipal(
  principals: readonly GrantPrincipal[],
  input: PrincipalInput,
  context: GrantContext,
): GrantPrincipal[] {
  const removed = principalOf(input, { ...context, team: null });
  const isNamed = (principal: GrantPrincipal): boolean => {
    const { environments: _environments, ...rest } = {
      environments: null,
      ...removed,
    };
    return Object.entries(rest).every(
      ([key, value]) =>
        JSON.stringify(Reflect.get(principal, key)) === JSON.stringify(value),
    );
  };
  return principals.filter((principal) => !isNamed(principal));
}
export function checkGrant(
  { principals, can }: Pick<GrantInput, "principals" | "can">,
  context: GrantContext,
): Omit<StoredGrant, "id"> {
  if (principals.length === 0)
    throw invalidGrant("a grant names at least one principal");
  return {
    principals: addPrincipals([], principals, context),
    can: checkCan(can),
  };
}
