// The pod broker: how a provisioned container reads and pushes GitHub, and
// signs in to gateway, without ever holding a GitHub credential.
//
// A pod is provisioned with ONE capability: an HMAC, under a key derived from
// GATEWAY_BROKER_SECRET, of the person it acts for (`github:<numeric id>`)
// and its exact canonical repository list. gateway recomputes it rather than
// storing it, so the capability cannot be widened. The construction is the
// one CLANKER.NET's engine already mints (`pod-repos-v1`, domain
// `factory-git-broker`), so its pods' helpers work unchanged:
//
//   POST /broker/git-credential?repo=owner/name[&probe=1]
//        git's credential format: username=x-access-token / password=<App token>
//   POST /broker/github-token?repo=owner/name[&scope=git|actions|issues]
//        the same token as JSON
//   POST /broker/agent-token[?name=label]      (alias: /broker/gateway-token)
//        a gateway token for the agent <login>.<label> (default "pod")
//   GET  /broker/asked   how long ago the subject last wrote to one of their own agents: {ago_s}, null for never
//   GET  /broker/connections[?since=<version>&wait=<seconds>]
//        {version, connections: [{name, value}]}: what the subject connected
//        from the app (src/connect.js), for their own pod alone. `version`
//        moves on every change of the subject's connections. With `since`
//        equal to the current version and `wait` > 0 (at most 25, default 0)
//        the answer is held until the version moves or `wait` runs out, then
//        given the same way; without `since` it is immediate. The pod's `net`
//        container long-polls this to pick a connection up while it runs.
//
// The capability itself has no clock; what ends one is the server's BROKER EPOCH
// (GATEWAY_BROKER_EPOCH, a counter, default 0): raise it with the host spec's `gateway.brokerEpoch` and
// re-provision the pods (their capability is minted at provision) to end every one handed out so far.
// A pod also holds an EXPIRY PROOF, sent beside the capability as `x-factory-expiry: <unix seconds>.<mac>`:
// a MAC over the same epoch, subject and repository list and over that time, minted at provision, so a
// capability that leaked stops working at its time and a re-provision renews it. The proof is a
// separate header and the capability is unchanged, so neither side breaks the other:
//   - a server that predates it ignores the header and checks the capability as it always did;
//   - a proof that is present is ALWAYS checked, at every epoch: one that is malformed, forged, past its
//     time or further out than BROKER_EXPIRY_MAX_S is refused;
//   - a pod that predates it sends none. That is accepted unless the server requires one
//     (GATEWAY_BROKER_REQUIRE_EXPIRY, default off, independent of the epoch), so a pod that is already
//     running keeps working until its owner has re-provisioned the pods and then turns the requirement on.
//     While it is off, a leaked capability can leave the header out and never expire.
//
// Headers: `authorization: Bearer <capability>` (or Basic with it as the
// password, for git), `x-factory-subject`, `x-factory-repos`.
//
// A token is handed out only for a repository on the pod's signed list, for a
// person who has signed in to gateway, after the GitHub App confirms that
// person can currently push it. One audit line per answer.

import { githubApp, isRepo, SCOPES, DEFAULT_SCOPE, gateRepos, gateMode, repoGate } from "./github-app.js";
import { accessStillOk, authCall, githubSettings } from "./auth.js";
import { GUEST_SCOPE } from "./board-guests.js";
import { AGENT_LABEL_RE, agentIdFor, sameHex } from "./util.js";
import { connectionsFor, waitForConnections } from "./connect.js";
import { verifyWithAny } from "./keys.js";

const SUBJECT_RE = /^[A-Za-z0-9_.-]{1,64}:[A-Za-z0-9_.-]{1,64}$/;
const MAX_REPOS = 64;
const MAX_REPOS_HEADER = 8192;
/** The longest `wait` (seconds) a connections read may ask for; more is capped to it. */
export const CONNECTIONS_WAIT_MAX_S = 25;
const enc = new TextEncoder();
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

const deny = (status, detail, stage, headers = {}) =>
  new Response(`${detail}\n`, {
    status,
    headers: { "content-type": "text/plain", "cache-control": "no-store", "x-factory-broker-stage": stage, ...headers },
  });

// The server address an agent token is for: the address a pod reaches this gateway at
// (GATEWAY_POD_ORIGIN: Traefik's container name on a host that is one machine, whose public origin is
// a `localhost` name or a device of the tailnet that no container can open), else the public origin.
export function agentBase(env, url) {
  const pod = String(env.GATEWAY_POD_ORIGIN || "").replace(/\/+$/, "");
  if (pod) return pod;
  const pub = String(env.GATEWAY_PUBLIC_ORIGIN || "").replace(/\/+$/, "");
  return pub || url.origin;
}

function canonicalRepos(values) {
  if (!values.length || values.length > MAX_REPOS) return null;
  if (values.some((r) => !isRepo(r))) return null;
  return [...new Set(values.map((r) => r.toLowerCase()))].sort();
}

async function hmac(keyText, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(keyText), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

/**
 * The broker epoch a server is at (GATEWAY_BROKER_EPOCH): a counter the host's owner raises to end
 * every capability handed out so far without rotating the secret. Unset, empty or 0 is epoch 0, whose
 * capabilities are the original construction byte for byte; anything else that is not a
 * non-negative integer is null (the broker then answers nothing: a typo must not quietly keep
 * old capabilities alive).
 */
export function brokerEpoch(env) {
  const raw = String(env.GATEWAY_BROKER_EPOCH ?? "").trim();
  if (raw === "") return 0;
  return /^\d{1,9}$/.test(raw) ? Number(raw) : null;
}

// The capability for a person and a repository list (what the engine mints). Epoch 0 is the
// original construction; a later epoch signs a payload that names it, so nothing minted at an
// earlier epoch verifies (and a capability of epoch n is not one of any other).
export async function brokerCapability(secret, subject, repos, epoch = 0) {
  const key = await hmac(secret, "factory-git-broker");
  const list = canonicalRepos(repos).join(",");
  return hmac(key, epoch === 0 ? `pod-repos-v1\n${subject}\n${list}` : `pod-repos-v2\nepoch=${epoch}\n${subject}\n${list}`);
}

/**
 * Whether this server refuses a capability that carries no expiry proof (GATEWAY_BROKER_REQUIRE_EXPIRY:
 * `1` or `true`, any case). Off by default and apart from the epoch: an operator turns it on once the pods
 * have been provisioned again by an engine that mints a proof. Anything else is off.
 */
export function brokerRequiresExpiry(env) {
  return /^(1|true)$/i.test(String(env.GATEWAY_BROKER_REQUIRE_EXPIRY ?? "").trim());
}

/** The furthest a proof may name from now: a capability does not outlive a year, whatever a pod claims. */
export const BROKER_EXPIRY_MAX_S = 366 * 24 * 3600;
const EXPIRY_RE = /^(\d{9,11})\.([0-9a-f]{64})$/;

/**
 * The expiry proof a pod holds: `<unix seconds>.<mac>`, the MAC over the epoch, the time, the person
 * and the canonical repository list, under the same key as the capability. The engine mints the same bytes
 * (`brokerExpiry`, packages/orchestrator/src/container/broker.ts); tests/broker-contract.test.ts holds the two together.
 */
export async function brokerExpiry(secret, subject, repos, epoch, expires) {
  return `${expires}.${await expiryMac(secret, subject, repos, epoch, expires)}`;
}
async function expiryMac(secret, subject, repos, epoch, expires) {
  const key = await hmac(secret, "factory-git-broker");
  const list = canonicalRepos(repos).join(",");
  return hmac(key, `pod-repos-expiry-v1\nepoch=${epoch}\nexp=${expires}\n${subject}\n${list}`);
}

/** The proof's verdict: `ok`, `missing`, `malformed`, `forged` or `expired`. */
async function expiryVerdict(secret, subject, repos, epoch, proof, nowSeconds) {
  if (proof === null) return "missing";
  const m = EXPIRY_RE.exec(proof);
  if (!m) return "malformed";
  const expires = Number(m[1]);
  if (!sameHex(m[2], await expiryMac(secret, subject, repos, epoch, expires))) return "forged";
  if (expires <= nowSeconds) return "expired";
  if (expires > nowSeconds + BROKER_EXPIRY_MAX_S) return "malformed";
  return "ok";
}

function presented(request) {
  const h = request.headers.get("authorization") ?? "";
  const bearer = /^Bearer (\S+)$/i.exec(h);
  if (bearer) return bearer[1];
  const basic = /^Basic (\S+)$/i.exec(h);
  if (!basic) return null;
  try {
    const d = atob(basic[1]);
    const i = d.indexOf(":");
    return i < 0 ? null : d.slice(i + 1);
  } catch {
    return null;
  }
}

async function caller(env, request) {
  const secret = env.GATEWAY_BROKER_SECRET;
  if (!secret) return deny(501, "this gateway holds no broker secret", "authenticate");
  const challenge = { "www-authenticate": 'Basic realm="factory-broker"' };
  const cap = presented(request);
  if (cap === null) return deny(401, "a broker capability is required", "authenticate", challenge);
  const subject = request.headers.get("x-factory-subject") ?? "";
  const raw = request.headers.get("x-factory-repos") ?? "";
  const repos = raw.length <= MAX_REPOS_HEADER ? canonicalRepos(raw.split(",")) : null;
  const epoch = brokerEpoch(env);
  if (epoch === null) return deny(500, "GATEWAY_BROKER_EPOCH is not a non-negative integer", "authenticate");
  // The capability may be under the secret or, during a rotation, the previous one (src/keys.js). The key it
  // matched is the one its expiry proof is judged under: two keys never vouch for one request.
  const signedWith = SUBJECT_RE.test(subject) && repos && raw === repos.join(",") ? await verifyWithAny(env, async (key) => sameHex(cap, await brokerCapability(key, subject, repos, epoch)), "capability") : null;
  if (signedWith === null) return deny(401, "the broker capability does not match the subject or repository list", "authenticate", challenge);
  // The expiry proof: checked whenever a pod sends one; a pod without one (provisioned before there was
  // one) is refused only when the server requires it.
  const verdict = await expiryVerdict(signedWith, subject, repos, epoch, request.headers.get("x-factory-expiry"), Math.floor(Date.now() / 1000));
  if (verdict === "expired") return deny(401, "the pod's broker capability has expired: re-provision the pod to renew it", "expired", challenge);
  if (verdict === "forged" || verdict === "malformed") return deny(401, "the broker capability's expiry does not match it", "authenticate", challenge);
  if (verdict === "missing" && brokerRequiresExpiry(env)) return deny(401, "the broker capability carries no expiry: re-provision the pod", "expired", challenge);
  return { subject, repos };
}

// The person behind a subject. Someone who has signed in to gateway is
// known already. Anyone else is looked up on GitHub by account id with the
// App: the capability is the engine's statement of whom the pod acts for (it
// signs it at provision, for the person who provisioned), so a pod keeps its
// git credentials across a switch of broker without its developer signing in
// first. Admission is unchanged either way: push access, asked of GitHub on
// every request below.
async function person(env, subject, why = {}) {
  const m = /^github:(\d+)$/.exec(subject);
  if (!m) {
    why.reason = "bad-subject";
    return null;
  }
  const githubId = Number(m[1]);
  const r = await env.AUTH.get(env.AUTH.idFromName("auth")).fetch("https://auth/", {
    method: "POST",
    body: JSON.stringify({ op: "person", github_id: githubId }),
  });
  if (r.ok) {
    const known = await r.json();
    if (known) return known;
  }
  const app = githubApp(env);
  const repos = gateRepos(env);
  if (!app || !repos.length) {
    why.reason = "no-app";
    return null;
  }
  try {
    const login = await app.login(githubId, repos[0]);
    if (login) return { github_id: githubId, login, resolved: true };
    why.reason = "no-account";
  } catch (e) {
    // A category and GitHub's own status line, never a credential: the
    // stage header carries it so an operator can tell "the App is not
    // installed on the gate repository" from "GitHub could not be asked".
    why.reason = "lookup-failed";
    why.detail = String(e?.message ?? e);
  }
  return null;
}

function audit(event) {
  console.log(JSON.stringify({ broker: event.kind, subject: event.subject, repo: event.repo ?? null, scope: event.scope ?? null, outcome: event.outcome }));
}

export const BROKER_PATHS = ["/broker/git-credential", "/broker/github-token", "/broker/agent-token", "/broker/gateway-token"];
/** The one broker READ: the subject's connected services (src/connect.js), for the pod's provision. */
export const BROKER_CONNECTIONS_PATH = "/broker/connections";

/** When the subject last wrote to one of their own agents: a host asks it for a pod that sleeps, and wakes the pod. */
export const BROKER_ASKED_PATH = "/broker/asked";

export async function brokerRoutes(env, request, url) {
  const connections = url.pathname === BROKER_CONNECTIONS_PATH;
  const asked = url.pathname === BROKER_ASKED_PATH;
  const read = connections || asked;
  if (!read && !BROKER_PATHS.includes(url.pathname)) return null;
  if (read ? request.method !== "GET" : request.method !== "POST") return deny(405, read ? "this is read with GET" : "a broker request is a POST", "method");
  const c = await caller(env, request);
  if (c instanceof Response) return c;
  const why = {};
  const who = await person(env, c.subject, why);
  const personStage = why.reason ? `person-${why.reason}` : "person";
  // A person whose last sign-in was as a guest of a board is not a member: what the broker hands out is a member's.
  // Their stored answer is the gates' (refused), asked again when it is stale like any other credential's.
  if (who?.person_guest) {
    const still = await accessStillOk(env, githubSettings(env), who);
    if (!still.ok) {
      audit({ kind: "guest", subject: c.subject, outcome: "guest" });
      return deny(403, `${GUEST_SCOPE}: ${still.detail}`, "guest");
    }
  }
  const personDetail = why.detail ? `this person has not signed in to gateway yet, and GitHub could not confirm them: ${why.detail}` : "this person has not signed in to gateway yet";

  // A time and nothing of the message. The answer is an age, so the host's clock and this one need not agree.
  if (asked) {
    if (!who) return deny(404, personDetail, personStage);
    const { ago_s } = await authCall(env, { op: "asked_get", login: who.login });
    return Response.json({ ago_s }, { headers: { "cache-control": "no-store" } });
  }

  // The subject's own connections and nobody else's: the capability names
  // the person, and the rows are keyed by that person's login. The audit
  // line counts; no value ever reaches a log.
  if (connections) {
    const rawSince = url.searchParams.get("since");
    const rawWait = url.searchParams.get("wait");
    if (rawSince !== null && !/^\d{1,15}$/.test(rawSince)) return deny(400, "since is a version: a non-negative integer", "request");
    const waitS = rawWait === null || rawWait === "" ? 0 : Number(rawWait);
    if (!Number.isFinite(waitS) || waitS < 0) return deny(400, `wait is a number of seconds, 0 to ${CONNECTIONS_WAIT_MAX_S}`, "request");
    if (!who) {
      console.log(JSON.stringify({ connect: "read", subject: c.subject, count: 0, outcome: "unknown-person" }));
      return deny(404, personDetail, personStage);
    }
    // Held while nothing changed since the version the pod holds; a version
    // it does not hold (older, or one a reset store never reached) answers now.
    if (rawSince !== null && waitS > 0) await waitForConnections(env, who.login, Number(rawSince), Math.min(CONNECTIONS_WAIT_MAX_S, waitS) * 1000);
    const r = await connectionsFor(env, who.login);
    console.log(JSON.stringify({ connect: "read", subject: c.subject, count: r.connections.length }));
    return Response.json(
      { version: r.version, connections: r.connections },
      { headers: { "cache-control": "no-store", "x-factory-broker-stage": r.configured ? "granted" : "connect-off" } },
    );
  }

  if (url.pathname === "/broker/agent-token" || url.pathname === "/broker/gateway-token") {
    if (!who) {
      audit({ kind: "agent-token", subject: c.subject, outcome: "unknown-person" });
      return deny(404, personDetail, personStage);
    }
    const label = url.searchParams.get("name") || "pod";
    if (!AGENT_LABEL_RE.test(label)) return deny(400, "name is a label of letters, digits, _ and -, at most 64", "request");
    const repos = gateRepos(env);
    const app = githubApp(env);
    if (repos.length && app) {
      const g = await repoGate(app, repos, who.login, gateMode(env));
      if (!g.ok && !g.unanswered) {
        audit({ kind: "agent-token", subject: c.subject, outcome: "no-repo-access" });
        return deny(403, g.detail, "access");
      }
    }
    const days = Math.min(githubSettings(env).ttlDays, Math.max(1, Number(env.GATEWAY_BROKER_TOKEN_TTL_DAYS) || 7));
    const r = await env.AUTH.get(env.AUTH.idFromName("auth")).fetch("https://auth/", {
      method: "POST",
      body: JSON.stringify({ op: "mint", login: who.login, github_id: who.github_id, agent: agentIdFor(who.login, label), ttl_days: days }),
    });
    const t = await r.json().catch(() => null);
    // Granted only when the Auth object gave a token: a refused or failed mint is not a grant, whatever the audit says.
    if (!r.ok || typeof t?.token !== "string") {
      audit({ kind: "agent-token", subject: c.subject, outcome: "mint-failed" });
      return deny(502, "the sign-in store could not issue a token", "mint");
    }
    audit({ kind: "agent-token", subject: c.subject, outcome: "granted" });
    const base = agentBase(env, url);
    return Response.json({ ok: true, token: t.token, base, agent: t.agent, expires_at: t.expires_at }, { headers: { "cache-control": "no-store" } });
  }

  // git-credential and github-token
  const asJson = url.pathname === "/broker/github-token";
  const repo = (url.searchParams.get("repo") || "").toLowerCase() || null;
  const probe = url.searchParams.get("probe") === "1";
  const rawScope = url.searchParams.get("scope");
  if (!asJson && rawScope !== null && rawScope !== DEFAULT_SCOPE) return deny(400, "/broker/git-credential answers only the git credential", "request");
  if (asJson && rawScope !== null && !SCOPES[rawScope]) return deny(400, `scope must be one of ${Object.keys(SCOPES).join(", ")}`, "request");
  const scope = asJson && rawScope ? rawScope : DEFAULT_SCOPE;
  if (repo !== null && !isRepo(repo)) return deny(400, "repo must be owner/name", "request");
  if (repo === null && !probe) return deny(400, "repo=<owner/name> is required", "request");
  const log = (outcome) => audit({ kind: "credential", subject: c.subject, repo, scope, outcome });
  // A probe has no body, so the reason a developer could not be confirmed (a
  // category and GitHub's own status line, never a credential) rides in a header.
  const empty = (status, stage) =>
    new Response(null, {
      status,
      headers: { "cache-control": "no-store", "x-factory-broker-stage": stage, ...(why.detail && stage.startsWith("person") ? { "x-factory-broker-detail": why.detail.slice(0, 200) } : {}) },
    });

  if (repo !== null && !c.repos.includes(repo)) {
    log("not-allowed");
    return probe ? empty(404, "allowlist") : deny(404, `this pod is not authorized for ${repo}`, "allowlist");
  }
  if (!who) {
    log("unknown-person");
    return probe ? empty(404, personStage) : deny(404, personDetail, personStage);
  }
  // The gate sign-in applies, asked again on every request: whoever cannot
  // push a gate repository gets no credential, signed in or not.
  const gate = gateRepos(env);
  if (gate.length && githubApp(env)) {
    const g = await repoGate(githubApp(env), gate, who.login, gateMode(env));
    if (!g.ok) {
      log(g.unanswered ? "app-unavailable" : "no-repo-access");
      return probe ? empty(g.unanswered ? 502 : 403, "access") : deny(g.unanswered ? 502 : 403, g.detail, "access");
    }
  }
  if (repo === null) return empty(204, "person");
  const app = githubApp(env);
  if (!app) {
    log("app-unavailable");
    return deny(501, "this gateway has no GitHub App (GATEWAY_GITHUB_APP_ID, GATEWAY_GITHUB_APP_KEY)", "app-token");
  }
  const a = await app.access(repo, who.login);
  if (a.unanswered) {
    log("app-unavailable");
    return deny(502, a.detail, "access");
  }
  if (!a.write) {
    log("no-write-access");
    return deny(403, `this person does not currently have write access to ${repo}`, "access");
  }
  let token;
  try {
    token = await app.token(repo, scope);
  } catch (e) {
    log("app-unavailable");
    return deny(e.status ?? 502, e.message, "app-token");
  }
  log("granted");
  if (probe) return empty(204, "granted");
  if (asJson) return Response.json({ ok: true, repo, scope, token }, { headers: { "cache-control": "no-store", "x-factory-broker-stage": "granted" } });
  return new Response(`username=x-access-token\npassword=${token}\n`, {
    headers: { "content-type": "text/plain", "cache-control": "no-store", "x-factory-broker-stage": "granted" },
  });
}
