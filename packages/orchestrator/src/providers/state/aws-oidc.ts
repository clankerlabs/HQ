import * as fs from "node:fs";
import type { FetchLike } from "../ingress/cloudflare-tunnel.ts";
import { maskInCi } from "../secrets/types.ts";

/**
 * OIDC FOR THE AWS STATE HOME. A runner that holds `id-token: write` (a GitHub
 * Actions job, or any runner that mounts a projected identity token) proves who
 * it is with a short-lived signed token, and the cloud's token service swaps
 * that for short-lived credentials of ONE role. Nothing the spec, the store or
 * the repository holds is a key: the role's trust policy names the repository
 * (and branch or environment) allowed to assume it.
 *
 * The engine does the swap itself (`AssumeRoleWithWebIdentity` is an unsigned
 * call: the token is the proof), so the credentials it hands the program are the
 * plain environment triple every AWS tool reads, and no AWS SDK is a
 * dependency. The result is cached for the
 * process: a CLI invocation is one run, and the role session outlives it.
 */
export interface OidcSettings {
  /** The role to assume: an identifier, not a credential. */
  roleArn: string;
  /** The `aud` claim the token is minted for (the role's trust policy checks it). */
  audience: string;
  sessionName: string;
}

export interface AwsSessionCredentials {
  AWS_ACCESS_KEY_ID: string;
  AWS_SECRET_ACCESS_KEY: string;
  AWS_SESSION_TOKEN: string;
}

interface Cached {
  credentials: AwsSessionCredentials;
  expiresAt: number;
}

/** A session is renewed when less than this is left. */
const RENEW_MARGIN_MS = 5 * 60 * 1000;

const cache = new Map<string, Cached>();

const key = (s: OidcSettings, region: string) =>
  [s.roleArn, s.audience, s.sessionName, region].join("|");

/** Forget every exchanged session (tests; a long-lived process that wants a fresh one). */
export function clearOidcSessions(): void {
  cache.clear();
}

/**
 * The runner's identity token. GitHub Actions: the job's request URL and bearer
 * (`ACTIONS_ID_TOKEN_REQUEST_URL` / `_TOKEN`, present only when the job holds
 * `id-token: write`), asked for `audience`. Any other runner: the file the AWS
 * tooling already names (`AWS_WEB_IDENTITY_TOKEN_FILE`, a projected token).
 */
export async function runnerIdentityToken(
  env: NodeJS.ProcessEnv,
  fetch: FetchLike,
  audience: string,
): Promise<string> {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (url && bearer) {
    const sep = url.includes("?") ? "&" : "?";
    const res = await fetch(
      `${url}${sep}audience=${encodeURIComponent(audience)}`,
      {
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json",
        },
      },
    );
    if (!res.ok)
      throw new Error(
        `the runner refused to mint an identity token (HTTP ${res.status})`,
      );
    let value: unknown;
    try {
      value = (JSON.parse(await res.text()) as { value?: unknown }).value;
    } catch {
      throw new Error("the runner's identity token response was not JSON");
    }
    if (typeof value !== "string" || value === "")
      throw new Error("the runner's identity token response had no token");
    maskInCi([value]);
    return value;
  }
  const file = env.AWS_WEB_IDENTITY_TOKEN_FILE;
  if (file) {
    let token: string;
    try {
      token = fs.readFileSync(file, "utf8").trim();
    } catch (e) {
      throw new Error(
        `the identity token file ${file} cannot be read (${(e as Error).message})`,
      );
    }
    if (!token) throw new Error(`the identity token file ${file} is empty`);
    maskInCi([token]);
    return token;
  }
  throw new Error(
    "the runner gave no identity token: in GitHub Actions give the job `permissions: id-token: write` (`idToken: true` in `standard.values` for the rendered workflows); elsewhere point AWS_WEB_IDENTITY_TOKEN_FILE at a token file",
  );
}

/** The token service's address: a stated endpoint (a mock, a VPC endpoint), else the regional one of the role's partition. */
export function stsEndpoint(
  roleArn: string,
  region: string,
  env: NodeJS.ProcessEnv,
): string {
  const stated = env.AWS_ENDPOINT_URL_STS || env.AWS_ENDPOINT_URL;
  if (stated) return stated;
  const suffix = roleArn.startsWith("arn:aws-cn:")
    ? "amazonaws.com.cn"
    : "amazonaws.com";
  return `https://sts.${region}.${suffix}/`;
}

/** The wire call, unsigned: the web identity token is the proof of who asks. */
export async function assumeRoleWithWebIdentity(o: {
  settings: OidcSettings;
  region: string;
  token: string;
  fetch: FetchLike;
  env: NodeJS.ProcessEnv;
}): Promise<{ credentials: AwsSessionCredentials; expiresAt: number }> {
  const body = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: o.settings.roleArn,
    RoleSessionName: o.settings.sessionName,
    WebIdentityToken: o.token,
  }).toString();
  const res = await o.fetch(stsEndpoint(o.settings.roleArn, o.region, o.env), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body,
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (!res.ok) {
    const err = (parsed as { Error?: { Code?: string; Message?: string } })
      ?.Error;
    throw new Error(
      `could not assume ${o.settings.roleArn} with the runner's identity token (HTTP ${res.status}${err?.Code ? `, ${err.Code}` : ""}${err?.Message ? `: ${err.Message}` : ""}) — check that the role's trust policy names this repository and the audience ${o.settings.audience}`,
    );
  }
  const c = (
    parsed as {
      AssumeRoleWithWebIdentityResponse?: {
        AssumeRoleWithWebIdentityResult?: {
          Credentials?: {
            AccessKeyId?: string;
            SecretAccessKey?: string;
            SessionToken?: string;
            Expiration?: number | string;
          };
        };
      };
    }
  )?.AssumeRoleWithWebIdentityResponse?.AssumeRoleWithWebIdentityResult
    ?.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken)
    throw new Error(
      `the token service's answer for ${o.settings.roleArn} held no credentials`,
    );
  // JSON answers carry the expiry as epoch seconds; accept an ISO string too.
  const exp =
    typeof c.Expiration === "number"
      ? c.Expiration * 1000
      : Date.parse(String(c.Expiration));
  return {
    credentials: {
      AWS_ACCESS_KEY_ID: c.AccessKeyId,
      AWS_SECRET_ACCESS_KEY: c.SecretAccessKey,
      AWS_SESSION_TOKEN: c.SessionToken,
    },
    expiresAt: Number.isFinite(exp) ? exp : Date.now() + 55 * 60 * 1000,
  };
}

/**
 * The role's session credentials for this process: from the cache while they
 * last, else a fresh identity token swapped at the token service. The secret
 * parts are registered with the masker before they are returned.
 */
export async function oidcSession(o: {
  settings: OidcSettings;
  region: string;
  fetch: FetchLike;
  env: NodeJS.ProcessEnv;
  now?: () => number;
}): Promise<AwsSessionCredentials> {
  const now = (o.now ?? Date.now)();
  const k = key(o.settings, o.region);
  const held = cache.get(k);
  if (held && held.expiresAt - now > RENEW_MARGIN_MS) return held.credentials;
  const token = await runnerIdentityToken(o.env, o.fetch, o.settings.audience);
  const got = await assumeRoleWithWebIdentity({ ...o, token });
  maskInCi([
    got.credentials.AWS_ACCESS_KEY_ID,
    got.credentials.AWS_SECRET_ACCESS_KEY,
    got.credentials.AWS_SESSION_TOKEN,
  ]);
  cache.set(k, got);
  return got.credentials;
}

/** The session already exchanged for these settings, or undefined (what a synchronous `env()` reads). */
export function oidcSessionHeld(
  settings: OidcSettings,
  region: string,
): AwsSessionCredentials | undefined {
  return cache.get(key(settings, region))?.credentials;
}
