// Signing a person in with GitHub's device flow, and what this client refuses of the gateway that asks for it.
import { setTimeout as delay } from "node:timers/promises";
import { StatusError, statusOf } from "./errors.ts";
import { cleartextProblem } from "./gateways.ts";
import { timedFetch } from "./http.ts";

/**
 * The GitHub a sign-in talks to: github.com, or the host a person names (`--github-host ghe.acme.example`,
 * or a whole address; plain http only to this machine). Never the gateway's choice: the gateway only
 * says which one it expects, and a sign-in told another stops and says so.
 */
export function githubBase(host?: string): string {
  if (!host) return "https://github.com";
  const text = /^[a-z]+:\/\//i.test(host) ? host : `https://${host}`;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new Error(`--github-host ${host} is not a host name`);
  }
  if (
    (u.protocol !== "https:" && u.protocol !== "http:") ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !/^\/?$/.test(u.pathname)
  ) {
    throw new Error(
      `--github-host ${host} is a host (ghe.example.com) or https://host, nothing more`,
    );
  }
  if (cleartextProblem(u.origin))
    throw new Error(
      `--github-host ${host} is plain http: GitHub is spoken to over https (http only on this machine)`,
    );
  return u.origin;
}

/**
 * The scopes a gateway may ask GitHub for when a person signs in: none (the public identity), or
 * `read:org` (the gateway's organisation gate reads the person's membership; apps/gateway/src/auth/gates.ts
 * signInScope asks for nothing else). A wider scope would hand the gateway more of the person's
 * GitHub than signing in needs.
 */
const SIGN_IN_SCOPES = ["read:org"];
/** Why `scope` (as the gateway's /auth/config gives it) is refused, or null. */
export function scopeProblem(scope?: string): string | null {
  const wide = (scope ?? "")
    .split(/[\s,]+/)
    .filter((s) => s && !SIGN_IN_SCOPES.includes(s));
  return wide.length
    ? `the gateway asks GitHub for ${wide.join(", ")}, more than a sign-in needs (at most: ${SIGN_IN_SCOPES.join(", ")}); not signing in`
    : null;
}

// GitHub's device flow (https://docs.github.com/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow):
// ask for a code, show it to the person, poll until they approve it.
/** How many polls in a row GitHub may leave unanswered before the sign-in gives up. */
const POLLS_UNANSWERED = 6;
interface DeviceCode {
  device_code?: string;
  user_code: string;
  verification_uri: string;
  interval?: number;
  expires_in?: number;
  error?: string;
  error_description?: string;
}
interface AccessToken {
  access_token?: string;
  interval?: number;
  error?: string;
  error_description?: string;
}
export async function githubDeviceFlow({
  clientId,
  githubUrl = "https://github.com",
  scope = "",
  onCode,
  sleep = delay,
}: {
  clientId: string;
  githubUrl?: string;
  scope?: string;
  onCode: (code: string, page: string) => void;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<string> {
  const post = async <T>(p: string, form: Record<string, string>) => {
    const res = await timedFetch(`${githubUrl.replace(/\/+$/, "")}${p}`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form).toString(),
    });
    if (!res.ok)
      throw new StatusError(
        `GitHub answered ${res.status} to ${p}`,
        res.status,
      );
    return (await res.json()) as T;
  };
  const code = await post<DeviceCode>("/login/device/code", {
    client_id: clientId,
    ...(scope ? { scope } : {}),
  });
  if (!code.device_code)
    throw new Error(
      `GitHub refused the device code request: ${code.error_description || code.error || "no device_code"}`,
    );
  onCode(code.user_code, code.verification_uri);
  const given = Number(code.interval);
  let interval = Number.isFinite(given) && given >= 0 ? given : 5;
  const deadline = Date.now() + (Number(code.expires_in) || 900) * 1000;
  let unanswered = 0;
  while (Date.now() < deadline) {
    await sleep(interval * 1000);
    let t: AccessToken;
    try {
      t = await post<AccessToken>("/login/oauth/access_token", {
        client_id: clientId,
        device_code: code.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      });
      unanswered = 0;
    } catch (error) {
      // The person is approving on another screen: a poll GitHub could not answer (a dropped connection, a 5xx) is asked again, a few times in a row.
      if ((statusOf(error) ?? 500) < 500) throw error;
      if (++unanswered >= POLLS_UNANSWERED) throw error;
      continue;
    }
    if (t.access_token) return t.access_token;
    if (t.error === "authorization_pending") continue;
    if (t.error === "slow_down") {
      interval = Number(t.interval) || interval + 5;
      continue;
    }
    throw new Error(
      t.error === "access_denied"
        ? "sign-in was cancelled on GitHub"
        : `GitHub sign-in failed: ${t.error_description || t.error}`,
    );
  }
  throw new Error("the GitHub code expired before it was approved");
}
