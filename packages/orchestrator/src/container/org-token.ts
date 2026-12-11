import { createSign } from "node:crypto";
import type { HostSpec } from "../schema/host.js";
import { secretName } from "../schema/refs.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";

/** Mints a short-lived token for reading one organisation's membership. */
export type OrgTokenSource = (org: string) => Promise<string>;

/** The secret names of the App that checks membership, on a host with or without gateway. */
export function orgAppSecretNames(spec: HostSpec): {
  appId: string;
  privateKey: string;
} {
  const from = spec.gateway?.appFrom;
  return {
    appId: secretName(from?.appId ?? "secret:gatewayAppId"),
    privateKey: secretName(from?.privateKey ?? "secret:gatewayAppPrivateKey"),
  };
}

function b64u(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** RS256, valid nine minutes, backdated a minute for clock skew. */
export function appJwt(appId: string, pem: string, nowSeconds: number): string {
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64u(
    JSON.stringify({
      iat: nowSeconds - 60,
      exp: nowSeconds + 540,
      iss: appId,
    }),
  );
  const sig = createSign("RSA-SHA256")
    .update(`${head}.${claims}`)
    .sign(pem.replace(/\\n/g, "\n"));
  return `${head}.${claims}.${b64u(sig)}`;
}

/**
 * Org membership is read with the GitHub App, not a person's token: an
 * installation token on the org, asked for `members: read` and nothing else,
 * minted per check and never stored. The App needs the Organization "Members:
 * read" permission and an installation on the org.
 */
export function orgTokenSource(
  spec: HostSpec,
  secrets: Record<string, string>,
  fetch: FetchLike,
  now: () => number = () => Date.now(),
): OrgTokenSource {
  const names = orgAppSecretNames(spec);
  const cache = new Map<string, Promise<string>>();

  async function call(path: string, jwt: string, body?: unknown) {
    const res = await fetch(`https://api.github.com${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "factory-engine",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok)
      throw new Error(
        `GitHub ${path} answered ${res.status} — is the App installed on the organisation, with Organization "Members: read"?`,
      );
    return JSON.parse(await res.text()) as Record<string, unknown>;
  }

  async function mint(org: string): Promise<string> {
    const appId = secrets[names.appId];
    const privateKey = secrets[names.privateKey];
    if (!appId || !privateKey)
      throw new Error(
        `access.github.org needs the GitHub App: set the host secrets ${names.appId} and ${names.privateKey} (the App needs Organization "Members: read" and an installation on ${org})`,
      );
    const jwt = appJwt(appId, privateKey, Math.floor(now() / 1000));
    const inst = await call(
      `/orgs/${encodeURIComponent(org)}/installation`,
      jwt,
    );
    if (typeof inst.id !== "number")
      throw new Error(`GitHub named no installation of the App on ${org}`);
    const tok = await call(`/app/installations/${inst.id}/access_tokens`, jwt, {
      permissions: { members: "read" },
    });
    if (typeof tok.token !== "string")
      throw new Error(`GitHub returned no installation token for ${org}`);
    return tok.token;
  }

  return (org) => {
    let pending = cache.get(org);
    if (!pending) {
      pending = mint(org);
      cache.set(org, pending);
      pending.catch(() => cache.delete(org));
    }
    return pending;
  };
}
