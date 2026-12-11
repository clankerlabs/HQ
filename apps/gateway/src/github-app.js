// The GitHub App: gateway's only GitHub credential, and optional.
//
// With an App configured (GATEWAY_GITHUB_APP_ID + GATEWAY_GITHUB_APP_KEY),
// gateway can
//   - gate sign-in on push access to named repositories
//     (GATEWAY_GITHUB_REPOS), asked of GitHub with the App's token:
//     GET /repos/{owner}/{repo}/collaborators/{login}/permission, and
//   - broker short-lived installation tokens to pods (src/broker.js).
// No person's GitHub token is ever kept: the App asks on everyone's behalf.
//
// Tokens are installation tokens for ONE repository with an explicit
// permission set (SCOPES), minted with an RS256 JWT and cached until five
// minutes before they expire. GitHub hands out the key as PKCS#1, which
// WebCrypto does not import, so it is wrapped into PKCS#8 first.

// The git scope can push code but not a workflow file: a token that could write `.github/workflows`
// would let a pod (or anything holding its capability) run its own code with the repository's CI
// and deploy secrets, so no scope here holds the `workflows` permission.
export const SCOPES = {
  git: { contents: "write" },
  actions: { actions: "write", metadata: "read" },
  issues: { issues: "write", metadata: "read" },
};
export const DEFAULT_SCOPE = "git";
// What the App's own lookups ask for -- who an account id is, what a login may
// do on a repository -- so they never depend on the write permissions the
// installation may not hold: GitHub answers 422 to a token request for a
// permission the installation lacks.
const LOOKUP = { metadata: "read" };
// What a git credential falls back to when the installation lacks the write
// permissions: a pod can still clone and pull, and a push is refused by GitHub.
const GIT_READ = { contents: "read", metadata: "read" };

// The gate's own rules live in lib/gate.mjs, which the server's launcher (lib/serve.mjs) checks before
// it starts and which src/ is bundled with: one definition of what a gate entry is.
import { isRepo, gateProblem } from "../lib/gate.mjs";
export { isRepo, gateProblem };

const enc = new TextEncoder();
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// ---- the key ---------------------------------------------------------------------

function derLength(n) {
  if (n < 0x80) return Uint8Array.of(n);
  const out = [];
  while (n > 0) {
    out.unshift(n & 0xff);
    n >>= 8;
  }
  return Uint8Array.of(0x80 | out.length, ...out);
}
function der(tag, body) {
  const len = derLength(body.length);
  const out = new Uint8Array(1 + len.length + body.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(body, 1 + len.length);
  return out;
}
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};
// AlgorithmIdentifier for rsaEncryption with NULL parameters.
const RSA_ALGORITHM = Uint8Array.of(0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00);

function importAppKey(pem) {
  const m = /-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([\s\S]+?)-----END \1-----/.exec(String(pem).replace(/\\n/g, "\n"));
  if (!m) throw new Error("GATEWAY_GITHUB_APP_KEY is not a PEM private key");
  const raw = Uint8Array.from(atob(m[2].replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  const pkcs8 = m[1] === "RSA PRIVATE KEY" ? der(0x30, concat(der(0x02, Uint8Array.of(0)), RSA_ALGORITHM, der(0x04, raw))) : raw;
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

async function appJwt(key, appId, nowSeconds) {
  const head = b64u(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64u(enc.encode(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) })));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${head}.${claims}`));
  return `${head}.${claims}.${b64u(sig)}`;
}

// ---- the App ---------------------------------------------------------------------

class AppError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
  }
}

// A cache of tokens keeps no entry past its expiry: a repository or organisation asked once does not stay for the isolate's life.
function forgetExpired(cache) {
  const now = Date.now();
  for (const [k, v] of cache) if (v.expiresAt <= now) cache.delete(k);
}

// One per isolate: the imported key, installation ids and live tokens are cached.
let cached = null;

export function githubApp(env) {
  const appId = env.GATEWAY_GITHUB_APP_ID;
  const pem = env.GATEWAY_GITHUB_APP_KEY;
  if (!appId || !pem) return null;
  const api = (env.GATEWAY_GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
  // The key's own text is part of what is cached: a rotated key of the same length is another App.
  const id = `${appId}\n${api}\n${pem}`;
  if (cached?.id === id) return cached.app;
  let key;
  const installations = new Map();
  const tokens = new Map();

  async function call(path, bearer, body) {
    let res;
    try {
      res = await fetch(api + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/vnd.github+json",
          "user-agent": "gateway",
          "x-github-api-version": "2022-11-28",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new AppError(502, `could not reach GitHub: ${e.message}`);
    }
    return res;
  }

  /** Whether a 403 is GitHub's rate or abuse limit (its headers and its words say so), not a refused permission. */
  async function limited(res) {
    if (res.headers.get("retry-after") !== null || res.headers.get("x-ratelimit-remaining") === "0") return true;
    const text = await res
      .clone()
      .text()
      .catch(() => "");
    return /rate limit|abuse/i.test(text);
  }

  /** A 2xx answer's JSON: a page that is not JSON (a proxy's error) is GitHub not answering, not a crash. */
  async function json(res) {
    try {
      return await res.json();
    } catch {
      throw new AppError(502, `GitHub answered ${res.status} with something that is not JSON`);
    }
  }

  async function jwt() {
    key ??= importAppKey(pem).catch((e) => {
      key = undefined;
      throw e;
    });
    return appJwt(await key, appId, Math.floor(Date.now() / 1000));
  }

  // An installation token for one repository and a permission set, cached
  // until five minutes before it expires.
  async function mint(repo, key, permissions) {
    const k = `${repo} ${key}`;
    const hit = tokens.get(k);
    if (hit && hit.expiresAt - Date.now() > 5 * 60_000) return hit.token;
    const bearer = await jwt();
    let inst = installations.get(repo);
    if (inst === undefined) {
      const r = await call(`/repos/${repo}/installation`, bearer);
      if (r.status === 404) throw new AppError(502, `the GitHub App is not installed on ${repo}`);
      if (r.status === 401) throw new AppError(502, "GitHub rejected the App's credentials (check GATEWAY_GITHUB_APP_ID and _KEY, and the clock)");
      if (!r.ok) throw new AppError(502, `GitHub answered ${r.status} looking up the App's installation on ${repo}`);
      inst = (await json(r)).id;
      installations.set(repo, inst);
    }
    const r = await call(`/app/installations/${inst}/access_tokens`, bearer, {
      repositories: [repo.split("/")[1]],
      permissions,
    });
    if (!r.ok) {
      installations.delete(repo);
      const e = new AppError(502, `GitHub answered ${r.status} minting a token for ${repo}`);
      e.githubStatus = r.status;
      throw e;
    }
    const t = await json(r);
    const expiresAt = Date.parse(t.expires_at);
    if (typeof t.token !== "string" || Number.isNaN(expiresAt)) throw new AppError(502, `GitHub returned no token for ${repo}`);
    forgetExpired(tokens);
    tokens.set(k, { token: t.token, expiresAt });
    return t.token;
  }

  // An installation token for one repository and scope.
  async function token(repo, scope = DEFAULT_SCOPE) {
    repo = String(repo).toLowerCase();
    if (!isRepo(repo)) throw new AppError(400, `${repo} is not a GitHub owner/name`);
    if (!SCOPES[scope]) throw new AppError(400, `scope must be one of ${Object.keys(SCOPES).join(", ")}`);
    try {
      return await mint(repo, scope, SCOPES[scope]);
    } catch (e) {
      // The installation lacks a write permission the git scope asks for:
      // hand out a read token, so a pod can still clone and pull.
      if (scope === DEFAULT_SCOPE && e.githubStatus === 422) return mint(repo, `${scope}-read`, GIT_READ);
      throw e;
    }
  }

  // A token for the App's own lookups: the least GitHub allows.
  const lookupToken = (repo) => mint(String(repo).toLowerCase(), "lookup", LOOKUP);

  // What a login may do on a repository, asked with the App's own token.
  // `unanswered` means GitHub could not be asked; that says nothing about the person.
  async function access(repo, login) {
    let t;
    try {
      t = await lookupToken(repo);
    } catch (e) {
      return { read: false, write: false, unanswered: true, detail: e.message };
    }
    const r = await call(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, t);
    if (r.status === 404) return { read: false, write: false, detail: `${login} is not a collaborator on ${repo}` };
    if (!r.ok) return { read: false, write: false, unanswered: true, detail: `GitHub answered ${r.status} to the permission lookup` };
    const body = await json(r).catch(() => null);
    if (body === null) return { read: false, write: false, unanswered: true, detail: "GitHub answered the permission lookup with something that is not JSON" };
    const permission = String(body.permission ?? "none");
    const role = String(body.role_name ?? permission);
    const write = ["admin", "maintain", "write"].includes(permission) || ["admin", "maintain", "write"].includes(role);
    return { read: write || permission !== "none", write, detail: `${login} holds ${role} on ${repo}` };
  }

  // The login behind a GitHub account id, asked with an installation token
  // for one of the App's repositories. `null` when GitHub has no such
  // account; throws AppError when GitHub could not be asked.
  async function login(githubId, repo) {
    const t = await lookupToken(repo);
    const r = await call(`/user/${Number(githubId)}`, t);
    if (r.status === 404) return null;
    if (!r.ok) throw new AppError(502, `GitHub answered ${r.status} looking up account ${githubId}`);
    const body = await json(r);
    return typeof body.login === "string" && Number(body.id) === Number(githubId) ? body.login : null;
  }

  // Is `login` an active member of an ORGANISATION, asked with the App's own token (never the
  // person's: it is not kept)? The App must be installed on the organisation with the Members
  // permission (read). `skipped` means the question cannot be asked of this App at all (not
  // installed there, or without that permission): that says nothing about the person.
  // `unanswered` means GitHub could not be asked.
  const orgInstallations = new Map();
  const orgTokens = new Map();
  async function orgToken(org) {
    const hit = orgTokens.get(org);
    if (hit && hit.expiresAt - Date.now() > 5 * 60_000) return hit.token;
    const bearer = await jwt();
    let inst = orgInstallations.get(org);
    if (inst === undefined) {
      const r = await call(`/orgs/${encodeURIComponent(org)}/installation`, bearer);
      if (r.status === 404) return { skipped: `the GitHub App is not installed on ${org}`, why: "not-installed" };
      if (!r.ok) throw new AppError(502, `GitHub answered ${r.status} looking up the App's installation on ${org}`);
      inst = (await json(r)).id;
      orgInstallations.set(org, inst);
    }
    const r = await call(`/app/installations/${inst}/access_tokens`, bearer, { permissions: { members: "read" } });
    // A 403 is also GitHub rate-limiting or blocking the App: that is GitHub not answering, not an App without the
    // permission, and a person who left the organisation must not pass the gate while it does.
    if (r.status === 403 && (await limited(r))) {
      orgInstallations.delete(org);
      throw new AppError(502, `GitHub is limiting the App's requests (${r.status}) minting a token for ${org}`);
    }
    if (r.status === 422 || r.status === 403) {
      orgInstallations.delete(org);
      return { skipped: `the GitHub App on ${org} does not hold the Members permission`, why: "no-permission" };
    }
    if (!r.ok) {
      orgInstallations.delete(org);
      throw new AppError(502, `GitHub answered ${r.status} minting a token for ${org}`);
    }
    const t = await json(r);
    const expiresAt = Date.parse(t.expires_at);
    if (typeof t.token !== "string" || Number.isNaN(expiresAt)) throw new AppError(502, `GitHub returned no token for ${org}`);
    forgetExpired(orgTokens);
    orgTokens.set(org, { token: t.token, expiresAt });
    return t.token;
  }
  async function orgMember(org, login) {
    let t;
    try {
      t = await orgToken(String(org).toLowerCase());
    } catch (e) {
      return { member: false, unanswered: true, detail: e.message };
    }
    if (typeof t !== "string") return { member: false, skipped: true, detail: t.skipped };
    const r = await call(`/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`, t);
    if (r.status === 404) return { member: false, detail: `${login} is not a member of ${org}` };
    if (!r.ok) return { member: false, unanswered: true, detail: `GitHub answered ${r.status} to the membership lookup` };
    const body = await json(r).catch(() => null);
    if (body === null) return { member: false, unanswered: true, detail: "GitHub answered the membership lookup with something that is not JSON" };
    return { member: body.state === "active", detail: `${login} is ${body.state ?? "not a member"} in ${org}` };
  }

  // Is `login` an active member of a TEAM of an organisation? The same App token as the organisation
  // question (the "Members: read" permission of the organisation covers teams too). The answer is
  // `member` (true or false) or `unanswered`, with `detail` saying why: GitHub unreachable or limiting
  // the App, and, never as "not a member", an App that is not installed on the organisation, that lacks
  // "Members: read", or a team GitHub cannot show it (a 404 on the membership alone is a person who is not in
  // the team, so the team itself is asked for before that is believed).
  const needsMembers = (org) => `the GitHub App needs the "Members: read" permission for the ${org} organisation (an owner of ${org} accepts it on the App's installation)`;
  async function teamMember(org, slug, login) {
    try {
      return await askTeam(String(org).toLowerCase(), String(slug).toLowerCase(), login);
    } catch (e) {
      // GitHub could not be reached (or answered with something that is no answer): that says nothing about the person.
      return { member: false, unanswered: true, detail: e.message };
    }
  }
  async function askTeam(org, slug, login) {
    const team = `${org}/${slug}`;
    const t = await orgToken(org);
    if (typeof t !== "string") {
      const why = t.why === "not-installed" ? `the GitHub App is not installed on ${org}; install it there with the "Members: read" permission` : needsMembers(org);
      return { member: false, unanswered: true, detail: `cannot read the ${team} team: ${why}` };
    }
    const base = `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}`;
    const r = await call(`${base}/memberships/${encodeURIComponent(login)}`, t);
    if (r.status === 403) {
      if (await limited(r)) return { member: false, unanswered: true, detail: `GitHub is limiting the App's requests (${r.status}) reading the ${team} team` };
      orgTokens.delete(org);
      return { member: false, unanswered: true, detail: `GitHub refused the App the ${team} team (${r.status}): ${needsMembers(org)}` };
    }
    if (r.status === 404) {
      const asked = await call(base, t);
      if (asked.ok) return { member: false, detail: `${login} is not in the ${team} team` };
      if (asked.status === 404 || asked.status === 403) {
        orgTokens.delete(org);
        return { member: false, unanswered: true, detail: `GitHub does not show the App the ${team} team (${asked.status}): check the team's name, and that ${needsMembers(org)}` };
      }
      return { member: false, unanswered: true, detail: `GitHub answered ${asked.status} looking up the ${team} team` };
    }
    if (!r.ok) return { member: false, unanswered: true, detail: `GitHub answered ${r.status} to the team membership lookup` };
    const body = await json(r).catch(() => null);
    if (body === null) return { member: false, unanswered: true, detail: "GitHub answered the team membership lookup with something that is not JSON" };
    return { member: body.state === "active", detail: `${login} is ${body.state ?? "not a member"} in the ${team} team` };
  }

  const app = { token, access, login, orgMember, teamMember };
  cached = { id, app };
  return app;
}

// Repositories that gate sign-in: write access to any one of them admits a login.
export function gateRepos(env) {
  return String(env.GATEWAY_GITHUB_REPOS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .filter(isRepo);
}

// How the gate repositories admit a login (GATEWAY_ADMIT): `any` (default) =
// write access to at least one of them; `all` = write access to every one.
export function gateMode(env) {
  return String(env.GATEWAY_ADMIT ?? "any").trim().toLowerCase() === "all" ? "all" : "any";
}

// Does `login` hold write access to the gate repositories: at least one
// (`any`, the default) or every one (`all`)?
export async function repoGate(app, repos, login, mode = "any") {
  const seen = [];
  for (const repo of repos) {
    const a = await app.access(repo, login);
    if (mode === "all") {
      if (!a.write) {
        // An unanswered question is not a refusal: report it as such.
        return { ok: false, unanswered: !!a.unanswered, detail: a.detail };
      }
      seen.push(a);
      continue;
    }
    if (a.write) return { ok: true, repo, detail: a.detail };
    seen.push(a);
  }
  if (mode === "all" && repos.length > 0) return { ok: true, repo: repos[0], detail: seen[0]?.detail ?? null };
  const unanswered = seen.find((a) => a.unanswered);
  return { ok: false, unanswered: !!unanswered, detail: (unanswered ?? seen[0])?.detail ?? "no repositories configured" };
}
