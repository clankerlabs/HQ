// Identity for the gateway: every user and agent is a GitHub login. The routes under /auth/.
//
// A person signs in once with GitHub (the CLI runs GitHub's device flow, or takes a GitHub token on stdin; the app runs
// the redirect flow, src/auth/web-auth.ts). The server asks GitHub who the token belongs to, checks the gates, and mints
// its own gateway token bound to that login. The GitHub token is used for that one check and never stored.
//
// Agent ids are derived from the login, so nobody can name themselves:
//   octocat            the person
//   octocat.claude-1   an agent run by that person (GitHub logins have no dots, so the login is always the part before
//                      the first dot)
//
// Where the rest of it is: the gates at sign-in (gates.ts), and asked again while a token lives (access.ts); the tokens and
// everything else that is kept (object.ts and its parts); who a request is from (principal.ts); the pods (pod-gate.ts).
//
// A board can also be for one GitHub team (src/board/teams.ts) and can admit GUESTS
// (GATEWAY_BOARD_GUESTS, src/board/guests.ts): named logins that none of the gates admit, for that board only.
import { guestBoardsOf } from "../board/guests.ts";
import type { Env } from "../shared/env.ts";
import { bearer, errorAnswer, fail, json } from "../shared/http.ts";
import { readObject, string } from "../shared/json.ts";
import { AGENT_LABEL_RE, agentIdFor, WORKSPACE_NAME } from "../shared/names.ts";
import { authStore } from "./client.ts";
import { AuthError } from "./errors.ts";
import {
  agentLabel,
  githubForm,
  githubToken,
  requireOwnClientToken,
} from "./gates.ts";
import { githubApp } from "./github-app.ts";
import { mintForGithubToken } from "./mint.ts";
import { openLimited } from "./open-limits.ts";
import {
  issuePodTicket,
  POD_BIND_SHAPE,
  POD_PATH_PREFIX,
  podCallback,
  podHost,
  podLogout,
  podVerify,
} from "./pod-gate.ts";
import {
  authenticate,
  isPerson,
  issueSocketTicket,
  type Principal,
} from "./principal.ts";
import {
  deviceFlowOn,
  type GithubSettings,
  githubSettings,
  podSettings,
  signInScope,
} from "./settings.ts";
import type { Mint } from "./tokens.ts";
import { WEB_FORWARDED, webFlowOn } from "./web-auth.ts";

const minted = (env: Env, token: string, label: string | undefined) =>
  mintForGithubToken(env, token, label, (what: Mint) =>
    authStore(env).tokens.mint(what),
  );

/** Handles /auth/* and a pod's /.cn/auth/*. A Response, or null when the path is not an auth route. */
export async function authRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const github = githubSettings(env);
  const path = (
    url.pathname === POD_PATH_PREFIX ||
    url.pathname.startsWith(`${POD_PATH_PREFIX}/`)
      ? `/auth/pod${url.pathname.slice(POD_PATH_PREFIX.length)}`
      : url.pathname
  ).replace(/\/+$/, "");
  if (path !== "/auth" && !path.startsWith("/auth/")) return null;
  const route = `${request.method} ${path}`;
  if (route === "GET /auth/verify") return podVerify(env, github, request, url);
  if (route === "GET /auth/config") return config(env, github, request, url);
  // Nobody signs in here, so nobody has a team to choose.
  if (github.mode !== "github" && route === "GET /auth/teams")
    return json({ teams: [] });
  if (github.mode !== "github")
    return fail(
      404,
      "auth_disabled",
      "this server runs without sign-in (open mode)",
    );
  try {
    const limited = await openLimited(env, request, route);
    if (limited) return limited;
    switch (route) {
      case "POST /auth/token": {
        const body = await readObject(request);
        const label = agentLabel(body.agent);
        const token = githubToken(body.github_token);
        await requireOwnClientToken(github, token);
        return json(await minted(env, token, label), 201);
      }
      case "POST /auth/device":
        return await beginDevice(env, github);
      case "POST /auth/device/token":
        return await finishDevice(env, github, request);
      case "GET /auth/pod/callback":
        return await podCallback(env, request, url);
      case "GET /auth/pod/logout":
        return podLogout(env, request, url);
    }
    // The web (redirect) flow is Better Auth's, run inside the Auth object: the app's backend starts it, forwards GitHub's
    // callback and exchanges the session it ends with for a token. Only those three are reachable.
    const exact = `${request.method} ${url.pathname}`;
    if (exact === "POST /auth/session" || WEB_FORWARDED.has(exact))
      return await authStore(env).fetch(request);
    const principal = await authenticate(env, request, url);
    if (!principal) return fail(401, "unauthorized", "sign in with `hq login`");
    return (
      (await signedIn(env, github, principal, route, request)) ??
      fail(404, "not_found", "not found")
    );
  } catch (e) {
    return errorAnswer(path, e);
  }
}

// What a client needs before it signs in is public: the mode and the GitHub app's client id. Which organisation and
// repositories admit a person, how long a token lives and the workspace a client opens are for a signed-in caller, so a
// stranger learns nothing of the gate from this route. Open mode has no gate and no sign-in, so it answers everything.
async function config(
  env: Env,
  github: GithubSettings,
  request: Request,
  url: URL,
): Promise<Response> {
  const signIn = github.mode === "github";
  // A token that does not open (revoked, expired, no longer admitted) is a stranger's here.
  const known =
    !signIn ||
    (bearer(request) !== null &&
      (await authenticate(env, request, url).catch(() => null)) !== null);
  return json({
    mode: github.mode,
    github: signIn
      ? {
          client_id: github.clientId || null,
          url: github.url,
          scope: signInScope(github),
          device_flow: deviceFlowOn(env, github),
          web_flow: webFlowOn(env, github, podSettings(env)),
        }
      : null,
    // `workspace`: the one a client opens when it has no other (the host's coordination workspace), so no client spells one.
    ...(known
      ? {
          org: github.orgs.join(",") || null,
          repos: github.repos,
          token_ttl_days: github.ttlDays,
          workspace: env.GATEWAY_DEFAULT_WORKSPACE || null,
        }
      : {}),
  });
}

// ---- GitHub's device flow, run by the server for a client that cannot call GitHub itself (a browser: GitHub's device
// endpoints answer no CORS). The GitHub token it yields is exchanged at once and never returned.

function assertDeviceFlow(env: Env, github: GithubSettings): void {
  if (!deviceFlowOn(env, github))
    throw new AuthError(
      501,
      "device_flow_off",
      "this server has no device sign-in (no GitHub OAuth client id, or GATEWAY_DEVICE_FLOW is off)",
    );
}

async function beginDevice(
  env: Env,
  github: GithubSettings,
): Promise<Response> {
  assertDeviceFlow(env, github);
  const scope = signInScope(github);
  const code = await githubForm(github, "/login/device/code", {
    client_id: github.clientId,
    ...(scope ? { scope } : {}),
  });
  if (!code.device_code)
    throw new AuthError(
      502,
      "github_error",
      `GitHub refused the device code request: ${string(code.error_description) || string(code.error) || "no device_code"}`,
    );
  return json({
    device_code: code.device_code,
    user_code: code.user_code,
    verification_uri: code.verification_uri,
    interval: Number(code.interval) || 5,
    expires_in: Number(code.expires_in) || 900,
  });
}

async function finishDevice(
  env: Env,
  github: GithubSettings,
  request: Request,
): Promise<Response> {
  assertDeviceFlow(env, github);
  const body = await readObject(request);
  const device_code = string(body.device_code);
  if (!device_code) return fail(400, "bad_request", "device_code is required");
  const label = agentLabel(body.agent);
  const answer = await githubForm(github, "/login/oauth/access_token", {
    client_id: github.clientId,
    device_code,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  if (answer.access_token)
    return json(
      await minted(env, githubToken(answer.access_token), label),
      201,
    );
  switch (answer.error) {
    case "authorization_pending":
    case "slow_down":
      return json(
        { pending: true, interval: Number(answer.interval) || undefined },
        202,
      );
    case "expired_token":
      return fail(410, "expired", "the code expired; start again");
    case "access_denied":
      return fail(403, "denied", "the sign-in was cancelled on GitHub");
    default:
      return fail(
        400,
        "device_flow_failed",
        string(answer.error_description) ||
          string(answer.error) ||
          "GitHub did not complete the sign-in",
      );
  }
}

// ---- the signed-in caller's own ------------------------------------------------------------

// A person's own token only: an agent's token (a pod's, an agent run's) is a lesser credential.
function assertPerson(principal: Principal, only: string): void {
  if (!isPerson(principal))
    throw new AuthError(
      403,
      "person_only",
      `only a person's own token ${only}`,
    );
}

async function signedIn(
  env: Env,
  github: GithubSettings,
  principal: Principal,
  route: string,
  request: Request,
): Promise<Response | null> {
  const { tokens } = authStore(env);
  switch (route) {
    case "GET /auth/whoami":
      return json(
        principal.guest
          ? {
              ...principal,
              boards: guestBoardsOf(env, principal.login),
            }
          : principal,
      );
    // The teams a person may make a board for: theirs, in the organisations that admit people here.
    case "GET /auth/teams": {
      assertPerson(principal, "can choose a team");
      const app = githubApp(env);
      const teams = app
        ? await Promise.all(
            github.orgs.map((org) => app.teamsOf(org, principal.login)),
          )
        : [];
      return json({ teams: teams.flat() });
    }
    case "POST /auth/logout":
      if (principal.token_id)
        await tokens.revoke(principal.login, principal.token_id);
      return json({ ok: true });
    case "POST /auth/pod-ticket": {
      assertPerson(principal, "can open a pod");
      const pod = podSettings(env);
      if (!pod.configured)
        return fail(
          503,
          "pod_gate_off",
          "this server knows no pod zone (GATEWAY_POD_ZONE) or app origin (GATEWAY_APP_ORIGIN)",
        );
      const body = await readObject(request);
      const host = podHost(pod, string(body.host));
      if (!host)
        return fail(
          400,
          "bad_host",
          `host must be a pod hostname under ${pod.zone} (not the gateway's or the app's own)`,
        );
      // The digest of the nonce cookie the pod host holds for this sign-in (what the gate's redirect to the app carried).
      const bind = string(body.bind);
      if (!POD_BIND_SHAPE.test(bind))
        return fail(
          400,
          "bind_required",
          "bind is the digest the pod gate put in the sign-in address (`bind=`)",
        );
      const { ticket, expires_at } = await issuePodTicket(
        env,
        { login: principal.login, github_id: principal.github_id },
        host,
        bind,
      );
      return json({ ticket, host, expires_at }, 201);
    }
    case "POST /auth/ws-ticket": {
      const workspace = string((await readObject(request)).workspace);
      if (!WORKSPACE_NAME.test(workspace))
        return fail(
          400,
          "bad_workspace",
          "workspace is the name of a workspace",
        );
      const { ticket, expires_at } = await issueSocketTicket(
        env,
        principal,
        workspace,
      );
      return json({ ticket, workspace, expires_at }, 201);
    }
    case "POST /auth/agent-token": {
      assertPerson(principal, "can mint agent tokens");
      const body = await readObject(request);
      const label = string(body.agent);
      if (!AGENT_LABEL_RE.test(label))
        return fail(
          400,
          "bad_agent",
          "agent is a label of letters, digits, _ and -, at most 64",
        );
      const ttl_days = Math.min(
        github.ttlDays,
        Math.max(1, Number(body.ttl_days) || github.ttlDays),
      );
      return json(
        await tokens.mint({
          login: principal.login,
          github_id: principal.github_id,
          agent: agentIdFor(principal.login, label),
          ttl_days,
          ...(principal.guest ? { guest: true } : {}),
        }),
        201,
      );
    }
    case "GET /auth/tokens":
      assertPerson(principal, "lists tokens");
      return json(await tokens.list(principal.login));
    case "DELETE /auth/tokens": {
      // The kill switch: every token of the person's agents, ended at once. A person's call only (an agent that could end
      // its siblings could end the one that is watching it), and one audit line, never a token.
      assertPerson(principal, "ends every agent token");
      const revoked = await tokens.revokeAgents(principal.login);
      console.log(
        JSON.stringify({
          auth: "tokens.revoke_all",
          login: principal.login,
          revoked,
          by: principal.token_id,
        }),
      );
      return json({ ok: true, revoked });
    }
  }
  const one = /^DELETE \/auth\/tokens\/(t[0-9a-f]{12})$/.exec(route)?.[1];
  if (!one) return null;
  assertPerson(principal, "revokes tokens (an agent ends its own with logout)");
  return (await tokens.revoke(principal.login, one))
    ? json({ ok: true })
    : fail(404, "not_found", "no such token of yours");
}
