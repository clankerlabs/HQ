// `/w/:workspace/...`: who may come in, and the few routes that are answered here and not by the workspace's object.
//
// A workspace is as open as its board: where a board of the same name exists, a caller it lets read nothing reads nothing
// here, and one it lets post nothing writes nothing. Where there is none, or on an open server (nobody to judge), it is open
// to everyone admitted.
import { authenticate, isPerson, type Principal } from "../auth/principal.ts";
import { isGithubMode } from "../auth/settings.ts";
import { askBoardAs, workspaceAccess } from "../board/call.ts";
import type { Env } from "../shared/env.ts";
import { runRoute } from "../integrations/routes.ts";
import { pushRoute } from "../push/routes.ts";
import { canonicalPath, errorAnswer, Refused } from "../shared/http.ts";
import { LOGIN_RE } from "../shared/names.ts";
import { actorOf } from "./host.ts";
import { PRINCIPAL_HEADER } from "./object.ts";

const WORKSPACE_PATH = /^\/w\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\/.*)?$/;
/** The routes that carry the text of every channel: for a caller whose read on the board is not limited to some. */
const CHANNEL_FEEDS: readonly string[] = [
  "/activity",
  "/overview",
  "/events",
  "/ws",
];
const READS: readonly string[] = ["GET", "HEAD", "OPTIONS"];

export async function workspaceRoutes(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  // One spelling of the path before anything is decided on it: a rule that looked at the raw text would be a rule for a
  // different path than the one the object reads.
  const [, workspace, path = "/"] =
    WORKSPACE_PATH.exec(canonicalPath(url.pathname)) ?? [];
  if (!workspace) return null;
  try {
    const principal = await authenticate(env, request, url);
    if (principal)
      await assertMember(env, principal, workspace, request.method, path);
    else if (isGithubMode(env))
      throw new Refused(
        401,
        "unauthorized",
        "sign in with `hq login`, or use a token from `hq token create`",
      );
    const integration = /^\/integrations\/([^/]+)\/runs$/.exec(path)?.[1];
    if (integration)
      return await runRoute(env, request, url, {
        name: integration,
        workspace,
        principal,
      });
    if (path === "/push")
      return await pushRoute(env, request, deviceOwner(principal, url));
    return await env.WORKSPACE.getByName(workspace).fetch(
      forwarded(request, url, path, principal),
    );
  } catch (e) {
    return errorAnswer("/w", e);
  }
}

async function assertMember(
  env: Env,
  principal: Principal,
  workspace: string,
  method: string,
  path: string,
): Promise<void> {
  const access = await workspaceAccess(env, principal, workspace);
  if (access.state === "unavailable")
    throw new Refused(
      503,
      "board_unavailable",
      "the board that decides who is in this workspace did not answer",
    );
  // The socket is a GET that also writes (its `heartbeat` message registers presence), so it takes post.
  const isWrite = !READS.includes(method) || path === "/ws";
  if (access.state === "judged") {
    if (!(isWrite ? access.post : access.read))
      throw new Refused(
        403,
        "not_member",
        `${principal.login} may not ${isWrite ? "write to" : "read"} workspace ${workspace}: its board does not let them`,
      );
    if (!access.wide && CHANNEL_FEEDS.includes(path)) {
      throw new Refused(
        403,
        "channel_scoped",
        `${principal.login} may read some channels of the board of workspace ${workspace}, not all of it: its activity, overview, events and socket carry every channel`,
      );
    }
  }
  if (isWrite && /^\/repos\/[^/]+$/.test(path))
    await assertManager(env, principal, workspace);
}

/** The repository list is changed by a person who manages the workspace's board (by any person, where there is no board). */
async function assertManager(
  env: Env,
  principal: Principal,
  workspace: string,
): Promise<void> {
  if (!isPerson(principal))
    throw new Refused(
      403,
      "person_only",
      "the repository list is changed by a person, not by an agent's token",
    );
  const grants = await askBoardAs(
    env,
    { login: principal.login, label: null },
    workspace,
  )?.("GET", "/grants");
  await grants?.body?.cancel();
  if (grants && !grants.ok && grants.status !== 404)
    throw new Refused(
      403,
      "not_allowed",
      "changing the repository list takes managing this workspace's board",
    );
}

/** Whose browser asks for alerts: a person's, never an agent's. */
function deviceOwner(principal: Principal | null, url: URL): string {
  const { id } = actorOf(principal, url.searchParams.get("as"));
  if (!LOGIN_RE.test(id))
    throw new Refused(
      403,
      "person_only",
      "only a person's own browser can ask for alerts",
    );
  return id;
}

/** The request as the workspace's object gets it: without what opened it, and with whom it was found to be from. */
function forwarded(
  request: Request,
  url: URL,
  path: string,
  principal: Principal | null,
): Request {
  const inner = new URL(url);
  inner.pathname = path;
  inner.searchParams.delete("ticket");
  const toObject = new Request(inner, request);
  toObject.headers.delete("authorization");
  toObject.headers.delete(PRINCIPAL_HEADER);
  if (principal)
    toObject.headers.set(
      PRINCIPAL_HEADER,
      JSON.stringify({ login: principal.login, agent: principal.agent }),
    );
  return toObject;
}
