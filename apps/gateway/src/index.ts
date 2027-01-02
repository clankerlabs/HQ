// The gateway's Worker: the front door of a team's workspaces, boards and pods. It runs on workerd, Cloudflare's open-source
// Workers runtime; `gateway-server serve` starts it (src/server/).
//
// A request is bounded, and then offered to each area in turn: the first that knows its path answers. What is remembered
// lives in four kinds of Durable Object:
//
//   Auth           who signed in, their tokens, their connected services and their devices (src/auth/object.ts)
//   Workspace      one for each workspace: its repositories, agents, hooks and reviews (src/workspace/object.ts)
//   BoardObject    one for each board: the open board protocol (src/board/object.ts)
//   BoardRegistry  the list of the boards (src/board/registry.ts)
//
// Identity is the GitHub login. The Worker verifies the token of every request and hands an object the principal it
// resolved; a client's own copy of the headers that say so is dropped.
import { logAccessRecheckPolicy } from "./auth/access-policy.ts";
import { authenticate } from "./auth/principal.ts";
import { authRoutes } from "./auth/routes.ts";
import { githubSettings, isGithubMode } from "./auth/settings.ts";
import { boardsProblem } from "./board/call.ts";
import { guestFrontGate } from "./board/guest-gate.ts";
import { boardRoutes, frontendSessionRoutes } from "./board/routes.ts";
import { brokerRoutes } from "./broker/routes.ts";
import { addressRoutes } from "./connect/addresses.ts";
import { connectRoutes } from "./connect/routes.ts";
import type { Env } from "./shared/env.ts";
import { ROUTES } from "./shared/help.ts";
import { integrationRoutes } from "./integrations/routes.ts";
import { BODY_MAX_BYTES, boundedBody } from "./shared/body.ts";
import { errorAnswer, fail, json, text } from "./shared/http.ts";
import { shareRoutes } from "./shares/routes.ts";
import { toolsRoutes } from "./tools/routes.ts";
import { signInRoutes } from "./tools/sign-in.ts";
import { hookRoute } from "./workspace/hook-route.ts";
import { workspaceRoutes } from "./workspace/routes.ts";

export { Auth } from "./auth/object.ts";
export { BoardObject } from "./board/object.ts";
export { BoardRegistry } from "./board/registry.ts";
export { Workspace } from "./workspace/object.ts";

/** Answers a request it knows the path of; null for any other. */
type Area = (env: Env, request: Request, url: URL) => Promise<Response | null>;

/**
 * In the order they are asked. The guests' gate is first: a guest's token reaches its boards and its own sign-out, and is
 * refused everything else before any route reads the request.
 */
const AREAS: readonly Area[] = [
  about,
  guestFrontGate,
  shareRoutes,
  authRoutes,
  brokerRoutes,
  connectRoutes,
  addressRoutes,
  integrationRoutes,
  signInRoutes,
  toolsRoutes,
  hookRoute,
  boardRoutes,
  frontendSessionRoutes,
  workspaceRoutes,
];

/** The areas that bound a body themselves: a board takes files, a hook takes very little. */
const BOUNDS_ITS_OWN = /^\/(b(\/|$)|hooks\/|shares\/v1\/b\/)/;

export default {
  async fetch(request, env) {
    logAccessRecheckPolicy(env);
    const url = new URL(request.url);
    try {
      const bounded = BOUNDS_ITS_OWN.test(url.pathname)
        ? request
        : await boundedBody(request);
      if (!bounded)
        return fail(
          413,
          "too_large",
          `a request body is at most ${BODY_MAX_BYTES} bytes`,
        );
      for (const area of AREAS) {
        const answer = await area(env, bounded, url);
        if (answer) return answer;
      }
      return fail(
        404,
        "not_found",
        "not found",
        await routesFor(env, bounded, url),
      );
    } catch (e) {
      return errorAnswer(url.pathname.split("/")[1] ?? "", e);
    }
  },
} satisfies ExportedHandler<Env>;

async function about(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  switch (url.pathname) {
    case "/":
    case "/help":
      return json({
        name: "gateway",
        auth: githubSettings(env).mode,
        ...(await routesFor(env, request, url)),
      });
    case "/healthz": {
      // Green only when the list of boards answers too. The answer is a word either way; the reason is in the log.
      const problem = await boardsProblem(env, url);
      if (problem === null) return text("ok\n");
      console.error(
        JSON.stringify({
          healthz: "unavailable",
          detail: problem.slice(0, 500),
        }),
      );
      return text("unavailable\n", 503);
    }
    default:
      return null;
  }
}

/**
 * The route list, for a caller who may read it. A server with sign-in tells a stranger its name and mode and nothing of its
 * routes; an open one has no one to keep them from.
 */
async function routesFor(
  env: Env,
  request: Request,
  url: URL,
): Promise<{ routes?: readonly string[] }> {
  const mayRead =
    !isGithubMode(env) ||
    (await authenticate(env, request, url).catch(() => null));
  return mayRead ? { routes: ROUTES } : {};
}
