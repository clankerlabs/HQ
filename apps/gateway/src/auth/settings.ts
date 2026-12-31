// The sign-in settings, read from the Worker's bindings.
import type { Settings } from "../shared/env.ts";
import {
  type BoardTeam,
  gateMode,
  gateOrgs,
  gateProblem,
  gateRepos,
  parseBoardTeams,
} from "../shared/gate.ts";

export interface GithubSettings {
  readonly mode: "github" | "open";
  readonly gateProblem: string | null;
  readonly repos: readonly string[];
  readonly repoMode: "any" | "all";
  readonly recheckMs: number;
  readonly unknownMs: number;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly api: string;
  readonly url: string;
  readonly orgs: readonly string[];
  readonly boardTeams: ReadonlyMap<string, readonly BoardTeam[]>;
  readonly users: readonly string[];
  readonly ttlDays: number;
}

export const isGithubMode = (env: Settings): boolean =>
  env.GATEWAY_AUTH === "github";

export function githubSettings(env: Settings): GithubSettings {
  const signIn = isGithubMode(env);
  return {
    mode: signIn ? "github" : "open",
    // The server refuses to start without a usable gate (src/server/serve.ts); a Worker run any other way
    // fails closed on the same question: no sign-in, no token, no admission while this is set.
    gateProblem: signIn ? gateProblem(env) : null,
    repos: gateRepos(env),
    repoMode: gateMode(env),
    recheckMs: Math.max(10, Number(env.GATEWAY_ACCESS_RECHECK_S) || 600) * 1000,
    // How long GitHub being unreachable may stand in for an answer before a person is shut out.
    unknownMs: Math.max(
      1000,
      Number(env.GATEWAY_ACCESS_UNKNOWN_MS) || 24 * 60 * 60 * 1000,
    ),
    clientId: env.GATEWAY_GITHUB_CLIENT_ID || "",
    // The OAuth app's client secret, for the redirect (web) flow only: the code
    // GitHub sends back is exchanged with it. Never in a config response.
    clientSecret: env.GATEWAY_GITHUB_CLIENT_SECRET || "",
    api: (env.GATEWAY_GITHUB_API || "https://api.github.com").replace(
      /\/+$/,
      "",
    ),
    url: (env.GATEWAY_GITHUB_URL || "https://github.com").replace(/\/+$/, ""),
    // The organisations that admit a person: a member of any one signs in.
    orgs: gateOrgs(env.GATEWAY_GITHUB_ORG),
    // board name -> the teams whose members may use it.
    boardTeams: parseBoardTeams(env.GATEWAY_BOARD_TEAMS).boards,
    users: (env.GATEWAY_GITHUB_USERS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    ttlDays: Math.min(
      365,
      Math.max(1, Number(env.GATEWAY_TOKEN_TTL_DAYS) || 30),
    ),
  };
}

/** Is there a gate at all: a list, an organisation or a repository? */
export const gated = (github: GithubSettings): boolean =>
  github.repos.length > 0 || github.orgs.length > 0 || github.users.length > 0;

/** The organisations as a sentence names them: "the acme organization", "any of the acme, beta organizations". */
export const orgsInWords = (github: GithubSettings): string =>
  github.orgs.length === 1
    ? `the ${github.orgs[0]} organization`
    : `any of the ${github.orgs.join(", ")} organizations`;

/**
 * Whether the server runs GitHub's device flow for a client that cannot (GATEWAY_DEVICE_FLOW, on unless it
 * says off). It needs the OAuth app's client id. The flow is open to anyone who can reach the server,
 * so a deployment nobody signs in to from a CLI turns it off.
 */
export const deviceFlowOn = (env: Settings, github: GithubSettings): boolean =>
  !!github.clientId &&
  !/^(0|false|off|no)$/i.test((env.GATEWAY_DEVICE_FLOW ?? "").trim());

/**
 * The OAuth scope sign-in asks GitHub for. Identity (`GET /user`) needs none, and the repository gate asks the GitHub
 * App, not the person: only the organisation gate reads the person's membership, which needs `read:org`. Asking for it
 * otherwise would put an organisation approval prompt in front of everyone for a check this server never makes.
 */
export const signInScope = (github: GithubSettings): string =>
  github.orgs.length ? "read:org" : "";

const hostOf = (url: string): string =>
  URL.canParse(url) ? new URL(url).hostname.toLowerCase() : "";

export interface PodSettings {
  readonly zone: string;
  readonly appOrigin: string;
  readonly appHost: string;
  readonly gatewayHost: string;
  readonly configured: boolean;
}

/** The pod gate's settings: the zone pods live under and the app a browser is sent to sign in. */
export function podSettings(env: Settings): PodSettings {
  const gatewayHost = hostOf(env.GATEWAY_PUBLIC_ORIGIN || "");
  const zone =
    (env.GATEWAY_POD_ZONE || "").trim().toLowerCase().replace(/\.$/, "") ||
    gatewayHost.split(".").slice(1).join(".");
  const appOrigin =
    (env.GATEWAY_APP_ORIGIN || "").trim().replace(/\/+$/, "") ||
    (zone ? `https://app.${zone}` : "");
  return {
    zone,
    appOrigin,
    appHost: hostOf(appOrigin),
    gatewayHost,
    configured: !!(zone && appOrigin),
  };
}

/** Where this gateway is reached from outside, or the address the request came to when none is set. */
export const publicOrigin = (env: Settings, url: URL): string =>
  env.GATEWAY_PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") || url.origin;
