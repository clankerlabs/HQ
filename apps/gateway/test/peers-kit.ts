// Two real gateways that name each other, for the peer suites (test/peers*.test.ts).
//
// `alpha` is the home of the board `ops` (acme's people sign in there); `beta` is another team's gateway (beta-org's
// people). Each pins the other's public key, so what the suites send is what two operators' gateways would send: a real
// workerd each, a fake GitHub each, the keys generated here. `beta` holds an App on beta-org, so it can answer "is alice
// in the platform team" when alpha asks.
import { generateKeyPairSync } from "node:crypto";
import type { Json } from "@clankerlabs/common/testing";
import { fakeGithub, freePort, testServer, type FakeApp } from "./helpers.ts";
import { importIdentity, type PeerIdentity } from "../src/peers/token.ts";
import { appKeys } from "./kit.ts";

const BROKER = "a-broker-secret-of-at-least-32-characters!";

/** A gateway's identity as the suites hold it: the PEM (what the host stores) and the signing object. */
export async function newIdentity(id: string) {
  const pem = generateKeyPairSync("ed25519").privateKey.export({
    type: "pkcs8",
    format: "pem",
  });
  return {
    pem: String(pem),
    identity: (await importIdentity(id, String(pem)))!,
  };
}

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
/** A call as a peer: `Authorization: Peer <token>`. */
export const asPeer = (
  url: string,
  token: string,
  method: string,
  p: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  call(url, null, method, p, body, {
    authorization: `Peer ${token}`,
    ...headers,
  });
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

/**
 * Two gateways. Options:
 *   boardPeers   alpha's `GATEWAY_BOARD_PEERS` (default: beta's platform team on `ops`), `null` for none
 *   vouch        what beta answers for, for alpha (default: the platform team)
 *   teams        beta's GitHub teams (default: alice is in beta-org/platform)
 *   peerLink     the `link` of alpha's peer entry for beta
 *   extraAlpha   more settings for alpha
 */
export type GatewayPair = Awaited<ReturnType<typeof gatewayPair>>;

type Settings = Record<string, string>;

export async function gatewayPair({
  boardPeers,
  vouch = ["beta-org/platform"],
  teams = { "beta-org/platform": ["alice"] },
  peerLink,
  extraAlpha = {},
  extraBeta = {},
  alphaOrgs = { acme: ["octo", "hubot", "mona"] },
}: {
  boardPeers?: Record<string, unknown[]> | null;
  vouch?: string[];
  teams?: Record<string, string[]>;
  peerLink?: unknown;
  extraAlpha?: Settings;
  extraBeta?: Settings;
  alphaOrgs?: Record<string, string[]>;
} = {}) {
  const alphaId = await newIdentity("alpha");
  const betaId = await newIdentity("beta");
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
  const alphaGh = await fakeGithub({ users: people, orgs: alphaOrgs });
  const betaGh = await fakeGithub({
    users: people,
    orgs: { "beta-org": ["alice", "bob", "carol"] },
    app: betaApp,
  });
  const entry = { peer: "beta", team: "beta-org/platform" };
  const boardPeersText =
    boardPeers === null
      ? undefined
      : JSON.stringify(boardPeers ?? { ops: [entry] });
  const alphaSettings = () => ({
    GATEWAY_GITHUB_API: alphaGh.url,
    GATEWAY_GITHUB_URL: alphaGh.url,
    GATEWAY_GITHUB_ORG: "acme",
    GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    GATEWAY_ACCESS_RECHECK_S: "10",
    GATEWAY_PUBLIC_ORIGIN: alphaOrigin,
    GATEWAY_IDENTITY_ID: "alpha",
    GATEWAY_PEERS: JSON.stringify([
      {
        id: "beta",
        origin: betaOrigin,
        key: betaId.identity.pin,
        ...(peerLink === undefined ? {} : { link: peerLink }),
      },
    ]),
    ...(boardPeersText ? { GATEWAY_BOARD_PEERS: boardPeersText } : {}),
    ...extraAlpha,
  });
  const betaSettings = () => ({
    GATEWAY_GITHUB_API: betaGh.url,
    GATEWAY_GITHUB_URL: betaGh.url,
    GATEWAY_GITHUB_ORG: "beta-org",
    GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    GATEWAY_GITHUB_APP_ID: String(betaApp.id),
    GATEWAY_ACCESS_RECHECK_S: "10",
    GATEWAY_PUBLIC_ORIGIN: betaOrigin,
    GATEWAY_IDENTITY_ID: "beta",
    GATEWAY_PEERS: JSON.stringify([
      { id: "alpha", origin: alphaOrigin, key: alphaId.identity.pin, vouch },
    ]),
    ...extraBeta,
  });
  const alphaSecrets = {
    GATEWAY_BROKER_SECRET: BROKER,
    GATEWAY_IDENTITY_KEY: alphaId.pem,
  };
  const betaSecrets = {
    GATEWAY_BROKER_SECRET: BROKER,
    GATEWAY_IDENTITY_KEY: betaId.pem,
    GATEWAY_GITHUB_APP_KEY: betaKeys.privateKey,
  };
  let a = await testServer({
    port: alphaPort,
    github: alphaSettings(),
    secrets: alphaSecrets,
  });
  let b = await testServer({
    port: betaPort,
    github: betaSettings(),
    secrets: betaSecrets,
  });
  return {
    alphaId,
    betaId,
    alphaGh,
    betaGh,
    betaApp,
    get alpha() {
      return a;
    },
    get beta() {
      return b;
    },
    get alphaUrl() {
      return a.url;
    },
    get betaUrl() {
      return b.url;
    },
    /** Runs a gateway again on its own data under changed settings (the operator's change reaches it when it starts). */
    async restartAlpha(over: Settings = {}) {
      await a.stop();
      a = await testServer({
        port: alphaPort,
        github: { ...alphaSettings(), ...over },
        secrets: alphaSecrets,
        dataDir: a.dataDir,
      });
      return a.url;
    },
    async restartBeta(over: Settings = {}) {
      await b.stop();
      b = await testServer({
        port: betaPort,
        github: { ...betaSettings(), ...over },
        secrets: betaSecrets,
        dataDir: b.dataDir,
      });
      return b.url;
    },
    async stop() {
      await Promise.all([a.stop(), b.stop()]);
      a.cleanup();
      b.cleanup();
      await Promise.all([alphaGh.close(), betaGh.close()]);
    },
    /** A request token beta makes for alpha (what beta's gateway would send). */
    token: (
      claims: Record<string, unknown> = {},
      o: Parameters<PeerIdentity["sign"]>[1] = {},
    ) => betaId.identity.sign({ aud: "alpha", act: "call", ...claims }, o),
  };
}
