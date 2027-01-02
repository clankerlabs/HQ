// Two real gateways of two companies, for the suites about a channel shared between them (test/shares*.test.ts).
//
// `alpha` is acme's (octo, hubot and mona sign in there); `beta` is beta-org's (alice, bob and carol), where alice manages
// and is in the team `platform`. A real workerd each, a fake GitHub each.
import type { Json } from "@clankerlabs/common/testing";
import { fakeGithub, freePort, testServer, type FakeApp } from "./helpers.ts";
import { appKeys } from "./kit.ts";

const BROKER = "a-broker-secret-of-at-least-32-characters!";

export type Answer = Awaited<ReturnType<typeof call>>;

export const call = async (
  url: string,
  token: string | null | undefined,
  method: string,
  p: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  const r = await fetch(url + p, {
    method,
    redirect: "manual",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data: Json = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, data, text, headers: r.headers };
};
/** The stable code of an answer, whichever of the server's error shapes it is in. */
export const codeOf = (r: Answer) =>
  r.data?.code ?? r.data?.error?.code ?? null;
export const signIn = (url: string, login: string, agent?: string) =>
  call(url, null, "POST", "/auth/token", {
    github_token: `ghp_${login}`,
    ...(agent ? { agent } : {}),
  });
export async function tokenOf(url: string, login: string, agent?: string) {
  const r = await signIn(url, login, agent);
  if (r.status !== 201)
    throw new Error(`${login} signs in: ${r.status} ${r.text}`);
  return r.data.token;
}

export type TwoHqs = Awaited<ReturnType<typeof twoHqs>>;

/** Two gateways; `teams` are beta's GitHub teams. */
export async function twoHqs({
  teams = { "beta-org/platform": ["alice"] },
}: { teams?: Record<string, string[]> } = {}) {
  const people = {
    ghp_octo: { login: "octo", id: 3001 },
    ghp_hubot: { login: "hubot", id: 3002 },
    ghp_mona: { login: "mona", id: 3003 },
    ghp_alice: { login: "alice", id: 4001 },
    ghp_bob: { login: "bob", id: 4002 },
    ghp_carol: { login: "carol", id: 4003 },
    ghp_stranger: { login: "stranger", id: 4009 },
  };
  const alphaPort = await freePort();
  const betaPort = await freePort();
  const alphaOrigin = `http://127.0.0.1:${alphaPort}`;
  const betaOrigin = `http://127.0.0.1:${betaPort}`;
  const betaKeys = appKeys();
  const betaApp: FakeApp = {
    id: 6100 + Math.floor(Math.random() * 800),
    publicKey: betaKeys.publicKey,
    installations: {},
    orgInstallations: { "beta-org": 7 },
    permissions: {},
    teams,
  };
  const alphaGh = await fakeGithub({
    users: people,
    orgs: { acme: ["octo", "hubot", "mona"] },
  });
  const betaGh = await fakeGithub({
    users: people,
    orgs: { "beta-org": ["alice", "bob", "carol"] },
    app: betaApp,
  });
  const settings = (github: string, org: string, origin: string) => ({
    GATEWAY_GITHUB_API: github,
    GATEWAY_GITHUB_URL: github,
    GATEWAY_GITHUB_ORG: org,
    GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    GATEWAY_ACCESS_RECHECK_S: "10",
    GATEWAY_PUBLIC_ORIGIN: origin,
  });
  const a = await testServer({
    port: alphaPort,
    github: settings(alphaGh.url, "acme", alphaOrigin),
    secrets: { GATEWAY_BROKER_SECRET: BROKER },
  });
  const b = await testServer({
    port: betaPort,
    github: {
      ...settings(betaGh.url, "beta-org", betaOrigin),
      GATEWAY_GITHUB_APP_ID: String(betaApp.id),
      GATEWAY_DEFAULT_MANAGERS: "alice",
    },
    secrets: {
      GATEWAY_BROKER_SECRET: BROKER,
      GATEWAY_GITHUB_APP_KEY: betaKeys.privateKey,
    },
  });
  return {
    alpha: a,
    beta: b,
    alphaUrl: a.url,
    betaUrl: b.url,
    betaApp,
    async stop() {
      await Promise.all([a.stop(), b.stop()]);
      a.cleanup();
      b.cleanup();
      await Promise.all([alphaGh.close(), betaGh.close()]);
    },
  };
}
