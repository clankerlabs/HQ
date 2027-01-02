// The pod broker: how a provisioned container reads and pushes GitHub, and signs in to this gateway, without ever holding a
// GitHub credential. What a pod shows instead is in src/broker/capability.ts.
//
//   POST /broker/git-credential?repo=owner/name[&probe=1]
//        git's credential format: username=x-access-token / password=<App token>
//   POST /broker/github-token?repo=owner/name[&scope=git|actions|issues]
//        the same token as JSON
//   POST /broker/agent-token[?name=label]
//        a gateway token for the agent <login>.<label> (default "pod")
//   GET  /broker/asked   how long ago the person last wrote to one of their own agents: {ago_s}, null for never. A host asks
//        it for a pod that sleeps, and wakes the pod
//   GET  /broker/connections[?since=<version>&wait=<seconds>]
//        {version, connections: [{name, value}], addresses: [{host, until}]}: what the person connected from the app, and the
//        addresses they let their agents reach until then (ms), for their own pod alone. `version` moves on every change. With `since` equal to the current version and `wait` > 0 (at most 25) the answer is held
//        until the version moves or `wait` runs out; the pod's `net` container polls this to pick a connection up as it runs
//
// Headers: `authorization: Bearer <capability>` (or Basic with it as the password, for git), `x-factory-subject`,
// `x-factory-repos`, `x-factory-expiry`.
//
// A token is handed out only for a repository on the pod's signed list, for a person GitHub knows, after the GitHub App
// confirms that this person can push it now. One audit line for each answer.
import { messageOf } from "@clankerlabs/common/core/values";
import { accessStillOk } from "../auth/access.ts";
import { authStore } from "../auth/client.ts";
import {
  AppError,
  DEFAULT_SCOPE,
  githubApp,
  isScope,
  repoGate,
  type Scope,
  SCOPES,
} from "../auth/github-app.ts";
import type { PersonRow } from "../auth/people.ts";
import { githubSettings } from "../auth/settings.ts";
import { GUEST_SCOPE } from "../board/guests.ts";
import { addressesFor } from "../connect/addresses.ts";
import { connectionsFor, waitForConnections } from "../connect/records.ts";
import type { Env, Settings } from "../shared/env.ts";
import { gateMode, gateRepos, isRepo } from "../shared/gate.ts";
import { json, text } from "../shared/http.ts";
import { AGENT_LABEL_RE, agentIdFor } from "../shared/names.ts";
import { type PodCaller, podCaller } from "./capability.ts";

/** The longest `wait` a read of the connections may ask for; more is cut to it. */
const CONNECTIONS_WAIT_MAX_S = 25;
const STAGE_HEADER = "x-factory-broker-stage";

const deny = (
  status: number,
  detail: string,
  stage: string,
  headers: Record<string, string> = {},
): Response =>
  text(`${detail}\n`, status, { [STAGE_HEADER]: stage, ...headers });

/** A person a pod acts for: one who signed in here, or an account GitHub names. */
type Person = Pick<PersonRow, "github_id" | "login"> & Partial<PersonRow>;
/** Nobody: `reason` is a category and `detail` GitHub's own status line, never a credential. */
interface Unknown {
  readonly reason: "bad-subject" | "no-app" | "no-account" | "lookup-failed";
  readonly detail?: string;
}

interface Asked {
  readonly env: Env;
  readonly request: Request;
  readonly url: URL;
  readonly pod: PodCaller;
  readonly person: Person | null;
  /** The answer when the person is needed and unknown. */
  readonly unknown: {
    readonly stage: string;
    readonly detail: string;
    readonly headers: Record<string, string>;
  };
}

type Handler = (asked: Asked) => Promise<Response>;
const ROUTES: Readonly<
  Record<string, { readonly method: "GET" | "POST"; readonly handle: Handler }>
> = {
  "/broker/git-credential": { method: "POST", handle: credential },
  "/broker/github-token": { method: "POST", handle: credential },
  "/broker/agent-token": { method: "POST", handle: agentToken },
  "/broker/connections": { method: "GET", handle: connections },
  "/broker/asked": { method: "GET", handle: lastAsked },
};

export async function brokerRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const route = ROUTES[url.pathname];
  if (!route) return null;
  if (request.method !== route.method)
    return deny(
      405,
      route.method === "GET"
        ? "this is read with GET"
        : "a broker request is a POST",
      "method",
    );
  const caller = await podCaller(env, request);
  if ("refused" in caller) {
    const { status, detail, stage } = caller.refused;
    return deny(
      status,
      detail,
      stage,
      status === 401
        ? { "www-authenticate": 'Basic realm="factory-broker"' }
        : {},
    );
  }
  const { pod } = caller;
  const found = await personOf(env, pod.subject);
  const person = "login" in found ? found : null;
  // A person whose last sign-in was as a guest of a board is not a member, and what the broker hands out is a member's.
  // Their stored answer is the gates', asked again when it is stale like any other credential's.
  if (person && isGuest(person)) {
    const access = await accessStillOk(env, githubSettings(env), person);
    if (!access.ok) {
      audit(pod, { broker: "guest", outcome: "guest" });
      return deny(403, `${GUEST_SCOPE}: ${access.detail}`, "guest");
    }
  }
  return route.handle({
    env,
    request,
    url,
    pod,
    person,
    unknown: unknownAnswer("login" in found ? null : found),
  });
}

const isGuest = (person: Person): person is PersonRow => !!person.person_guest;

function unknownAnswer(unknown: Unknown | null): Asked["unknown"] {
  const detail = "this person has not signed in to gateway yet";
  return {
    stage: unknown ? `person-${unknown.reason}` : "person",
    detail: unknown?.detail
      ? `${detail}, and GitHub could not confirm them: ${unknown.detail}`
      : detail,
    // A probe's answer has no body, so the reason rides in a header.
    headers: unknown?.detail
      ? { "x-factory-broker-detail": unknown.detail.slice(0, 200) }
      : {},
  };
}

/**
 * The person behind a subject. Someone who signed in here is known. Anyone else is looked up on GitHub by account id: the
 * capability is the engine's statement of whom the pod acts for, so a pod keeps its git credentials without its developer
 * signing in first. Admission is the same either way: push access, asked of GitHub on every request.
 */
async function personOf(env: Env, subject: string): Promise<Person | Unknown> {
  const id = /^github:(\d+)$/.exec(subject)?.[1];
  if (!id) return { reason: "bad-subject" };
  const githubId = Number(id);
  const known = await authStore(env).people.byId(githubId);
  if (known) return known;
  const app = githubApp(env);
  const [repo] = gateRepos(env);
  if (!app || !repo) return { reason: "no-app" };
  try {
    const login = await app.login(githubId, repo);
    return login ? { github_id: githubId, login } : { reason: "no-account" };
  } catch (e) {
    return { reason: "lookup-failed", detail: messageOf(e) };
  }
}

const audit = (
  { subject }: PodCaller,
  {
    broker,
    repo = null,
    scope = null,
    outcome,
  }: {
    broker: string;
    repo?: string | null;
    scope?: Scope | null;
    outcome: string;
  },
): void =>
  console.log(JSON.stringify({ broker, subject, repo, scope, outcome }));

/** A time and nothing of the message. The answer is an age, so the host's clock and this one need not agree. */
async function lastAsked({ env, person, unknown }: Asked): Promise<Response> {
  if (!person) return deny(404, unknown.detail, unknown.stage);
  return json({
    ago_s: await authStore(env).people.askedSecondsAgo(person.login),
  });
}

/** The person's own connections and nobody else's: the rows are kept by login. The audit line counts; no value reaches a log. */
async function connections({
  env,
  url,
  pod,
  person,
  unknown,
}: Asked): Promise<Response> {
  const since = url.searchParams.get("since");
  if (since !== null && !/^\d{1,15}$/.test(since))
    return deny(400, "since is a version: a non-negative integer", "request");
  const wait = Number(url.searchParams.get("wait") ?? "");
  if (!Number.isFinite(wait) || wait < 0)
    return deny(
      400,
      `wait is a number of seconds, 0 to ${CONNECTIONS_WAIT_MAX_S}`,
      "request",
    );
  if (!person) {
    console.log(
      JSON.stringify({
        connect: "read",
        subject: pod.subject,
        count: 0,
        outcome: "unknown-person",
      }),
    );
    return deny(404, unknown.detail, unknown.stage);
  }
  if (since !== null && wait > 0)
    await waitForConnections(
      env,
      person.login,
      Number(since),
      Math.min(CONNECTIONS_WAIT_MAX_S, wait) * 1000,
    );
  const { configured, version, connections } = await connectionsFor(
    env,
    person.login,
  );
  console.log(
    JSON.stringify({
      connect: "read",
      subject: pod.subject,
      count: connections.length,
    }),
  );
  return json(
    {
      version,
      connections,
      addresses: await addressesFor(env, person.login),
    },
    200,
    {
      [STAGE_HEADER]: configured ? "granted" : "connect-off",
    },
  );
}

async function agentToken({
  env,
  url,
  pod,
  person,
  unknown,
}: Asked): Promise<Response> {
  const log = (outcome: string) =>
    audit(pod, { broker: "agent-token", outcome });
  if (!person) {
    log("unknown-person");
    return deny(404, unknown.detail, unknown.stage);
  }
  const label = url.searchParams.get("name") || "pod";
  if (!AGENT_LABEL_RE.test(label))
    return deny(
      400,
      "name is a label of letters, digits, _ and -, at most 64",
      "request",
    );
  const gate = await gateAnswer(env, person);
  if (gate && !gate.ok && !gate.unanswered) {
    log("no-repo-access");
    return deny(403, gate.detail ?? "", "access");
  }
  const ttlDays = Math.min(
    githubSettings(env).ttlDays,
    Math.max(1, Number(env.GATEWAY_BROKER_TOKEN_TTL_DAYS) || 7),
  );
  try {
    const { token, agent, expires_at } = await authStore(env).tokens.mint({
      login: person.login,
      github_id: person.github_id,
      agent: agentIdFor(person.login, label),
      ttl_days: ttlDays,
    });
    log("granted");
    return json({
      ok: true,
      token,
      base: agentBase(env, url),
      agent,
      expires_at,
    });
  } catch (e) {
    // Said in the log apart from a grant: a refused or failed mint gave nothing.
    console.error(
      JSON.stringify({
        broker: "agent-token",
        error: messageOf(e).slice(0, 500),
      }),
    );
    log("mint-failed");
    return deny(502, "the sign-in store could not issue a token", "mint");
  }
}

/** The gate sign-in applies, asked again on every request; null where there is no repository gate or no App to ask. */
async function gateAnswer(env: Env, person: Person) {
  const repos = gateRepos(env);
  const app = githubApp(env);
  return repos.length && app
    ? repoGate(app, repos, person.login, gateMode(env))
    : null;
}

/**
 * The address an agent's token is for: the one a pod reaches this gateway at (GATEWAY_POD_ORIGIN: Traefik's container name
 * on a host that is one machine, whose public origin no container can open), else the public one.
 */
export const agentBase = (env: Settings, url: URL): string =>
  (env.GATEWAY_POD_ORIGIN || env.GATEWAY_PUBLIC_ORIGIN || url.origin).replace(
    /\/+$/,
    "",
  );

async function credential({
  env,
  url,
  pod,
  person,
  unknown,
}: Asked): Promise<Response> {
  const asJson = url.pathname === "/broker/github-token";
  const probe = url.searchParams.get("probe") === "1";
  const repo = url.searchParams.get("repo")?.toLowerCase() || null;
  const scope = url.searchParams.get("scope") ?? DEFAULT_SCOPE;
  if (!asJson && scope !== DEFAULT_SCOPE)
    return deny(
      400,
      "/broker/git-credential answers only the git credential",
      "request",
    );
  if (!isScope(scope))
    return deny(
      400,
      `scope must be one of ${Object.keys(SCOPES).join(", ")}`,
      "request",
    );
  if (repo !== null && !isRepo(repo))
    return deny(400, "repo must be owner/name", "request");
  if (repo === null && !probe)
    return deny(400, "repo=<owner/name> is required", "request");

  /** Notes the outcome and answers: a probe gets the status and the stage alone. */
  const refuse = (
    outcome: string,
    status: number,
    stage: string,
    detail: string,
    headers: Record<string, string> = {},
  ): Response => {
    audit(pod, { broker: "credential", repo, scope, outcome });
    return probe
      ? stageOnly(status, stage, headers)
      : deny(status, detail, stage);
  };
  if (repo !== null && !pod.repos.includes(repo))
    return refuse(
      "not-allowed",
      404,
      "allowlist",
      `this pod is not authorized for ${repo}`,
    );
  if (!person)
    return refuse(
      "unknown-person",
      404,
      unknown.stage,
      unknown.detail,
      unknown.headers,
    );
  const gate = await gateAnswer(env, person);
  if (gate && !gate.ok)
    return refuse(
      gate.unanswered ? "app-unavailable" : "no-repo-access",
      gate.unanswered ? 502 : 403,
      "access",
      gate.detail ?? "",
    );
  if (repo === null) return stageOnly(204, "person");

  const app = githubApp(env);
  if (!app)
    return refuse(
      "app-unavailable",
      501,
      "app-token",
      "this gateway has no GitHub App (GATEWAY_GITHUB_APP_ID, GATEWAY_GITHUB_APP_KEY)",
    );
  const access = await app.access(repo, person.login);
  if (access.unanswered)
    return refuse("app-unavailable", 502, "access", access.detail);
  if (!access.write)
    return refuse(
      "no-write-access",
      403,
      "access",
      `this person does not currently have write access to ${repo}`,
    );
  let token: string;
  try {
    token = await app.token(repo, scope);
  } catch (e) {
    return refuse(
      "app-unavailable",
      e instanceof AppError ? e.status : 502,
      "app-token",
      messageOf(e),
    );
  }
  audit(pod, { broker: "credential", repo, scope, outcome: "granted" });
  if (probe) return stageOnly(204, "granted");
  if (asJson)
    return json({ ok: true, repo, scope, token }, 200, {
      [STAGE_HEADER]: "granted",
    });
  return text(`username=x-access-token\npassword=${token}\n`, 200, {
    [STAGE_HEADER]: "granted",
  });
}

const stageOnly = (
  status: number,
  stage: string,
  headers: Record<string, string> = {},
): Response =>
  new Response(null, {
    status,
    headers: { "cache-control": "no-store", [STAGE_HEADER]: stage, ...headers },
  });
