// The coordinator client: everything the CLI and the MCP server do against a
// server and a workspace directory, as functions that return data and throw
// on failure. No process exits, no printing; `log` gets progress lines.
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { hostname, userInfo, homedir } from "node:os";
import path from "node:path";
import { transition } from "./lifecycle.mjs";
import { REPO_HEAD } from "./repo-head-lifecycle.mjs";
import { branchProblem, repoNameProblem, repoUrlProblem } from "./repo-spec.mjs";
import { cleartextProblem, isLoopback, parseBoardAddress, sameServer } from "./gateways.mjs";

const execFileP = promisify(execFile);

/**
 * A call that its caller may stop. `cancellation.run(signal, fn)` makes `signal` (an AbortSignal) the one
 * that every request to the server made inside `fn` ends with, and the one a sync or a publish looks at
 * before each repository. A git command that is already running is left to finish: stopped half way it
 * could leave a checkout between two commits. The MCP server uses it for a cancelled tool call.
 */
export const cancellation = new AsyncLocalStorage();

/**
 * One path segment from a name or an id that a caller (a tool input, a config file) chose.
 * `encodeURIComponent` leaves `.` and `..` alone and a URL's dot segments are resolved before the
 * request is sent, so `..` would name the parent route instead of the object.
 */
export function seg(value) {
  const s = String(value);
  if (s === "" || s === "." || s === "..") throw new Error(`\`${s}\` is not a valid name or id`);
  return encodeURIComponent(s);
}
/** How long a request waits for its answer; a long poll (a `wait` in its query) waits longer. */
const REQUEST_TIMEOUT_MS = 30_000;
const LONG_POLL_TIMEOUT_MS = 10 * 60_000;
const timeoutFor = (url) => {
  try {
    return Number(new URL(url).searchParams.get("wait")) > 0 ? LONG_POLL_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  } catch {
    return REQUEST_TIMEOUT_MS;
  }
};

/**
 * `fetch` with an end: every request of this client goes through it. `init.signal` (a caller's
 * cancellation) still ends it; `timeoutMs` (default: by the URL, see timeoutFor) ends it too, with an
 * error that says which server did not answer. `secret: true` says the request carries a token, which
 * goes over https only, or over http to this machine (gateways.mjs cleartextProblem).
 */
export async function timedFetch(url, { secret = false, timeoutMs = timeoutFor(url), ...init } = {}) {
  const insecure = secret ? cleartextProblem(url) : null;
  if (insecure) throw new Error(insecure);
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  } catch (e) {
    if (timeout.aborted && !init.signal?.aborted) throw new Error(`${new URL(url).origin} did not answer in ${timeoutMs / 1000} s`);
    throw e;
  }
}

function stopIfCancelled() {
  if (cancellation.getStore()?.aborted) throw new Error("cancelled");
}

// A refusal from the server. `status` is the HTTP status, `data` its JSON body
// (with a stable `code`), so callers can map 409 to "conflict".
export class GatewayError extends Error {
  constructor(status, data) {
    super(typeof data === "string" ? data : data?.detail ?? data?.error ?? JSON.stringify(data));
    this.status = status;
    this.data = data;
    this.code = data?.code;
  }
}

/**
 * The name an open server (no sign-in) knows a board's caller by: the agent given, else the OS
 * user, as a login (`<login>` or `<login>.<label>`). A signed-in server never sees it: there the
 * gateway token is the identity.
 */
export function openName(agent) {
  let raw = String(agent || "");
  if (!raw) {
    try {
      raw = userInfo().username;
    } catch {
      raw = "someone";
    }
  }
  const [login, ...label] = raw.split("@")[0].split(".");
  const clean = login.replace(/[^A-Za-z0-9-]/g, "-").replace(/^-+/, "").slice(0, 39) || "someone";
  return label.length ? `${clean}.${label.join(".")}` : clean;
}

/**
 * Whether an identity is an agent's (`<login>.<label>`) and not a person's (`<login>`). An open
 * server knows a caller by the name it gives (`<login>@<host>` is a person on a machine), so the
 * name is read the way the server reads it (openName).
 */
export function isAgentIdentity(id) {
  return openName(id).includes(".");
}

/** What a person's token is refused with where an agent's is required. */
export class PersonRefused extends Error {
  constructor(id) {
    super(`${id} is a person, not an agent: an agent tool runs with an agent's token (<login>.<label>). Make one with \`hq token create --name NAME\` and give it as GATEWAY_TOKEN`);
    this.name = "PersonRefused";
    this.identity = id;
  }
}

function defaultAgent() {
  let user = "agent";
  try {
    user = userInfo().username;
  } catch {
    /* no passwd entry */
  }
  return `${user}@${hostname()}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 128);
}

// ---- credentials ------------------------------------------------------------------
// `hq login` saves the token per server in $GATEWAY_CONFIG_DIR/credentials.json
// (default ~/.config/gateway), mode 0600. The folder keeps the server's name, so a person signed in
// earlier is still signed in (test/rename.test.mjs).

function configDir(env = process.env) {
  return env.GATEWAY_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "gateway");
}
const credentialsFile = (env) => path.join(configDir(env), "credentials.json");
export const serverKey = (server) => server.replace(/\/+$/, "");

function readCredentials(env = process.env) {
  try {
    return JSON.parse(readFileSync(credentialsFile(env), "utf8"));
  } catch {
    // missing or unreadable: no saved login
    return { servers: {} };
  }
}
// A server as the key that compares: scheme and host in lower case, no trailing slash.
function keyOf(server) {
  try {
    const u = new URL(server);
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return serverKey(String(server));
  }
}
export function savedCredential(server, env = process.env) {
  const servers = readCredentials(env).servers ?? {};
  const exact = servers[serverKey(server)];
  if (exact) return exact;
  const want = keyOf(server);
  for (const [saved, cred] of Object.entries(servers)) if (keyOf(saved) === want) return cred;
  return null;
}
export function saveCredential(server, cred, env = process.env) {
  const all = readCredentials(env);
  all.servers ??= {};
  if (cred) all.servers[serverKey(server)] = cred;
  else delete all.servers[serverKey(server)];
  mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  // One rename, so a crash never leaves a half-written file holding every saved sign-in.
  const tmp = `${credentialsFile(env)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, credentialsFile(env));
}

/** The saved sign-ins as they are kept: {<server>: {token, token_id, login, agent, expires_at}}. */
export function readSavedServers(env = process.env) {
  return readCredentials(env).servers ?? {};
}

/**
 * The token to send to `server`. The home gateway's token (`home.token`: --token-stdin, GATEWAY_TOKEN, or the
 * saved login of the default server) goes to the home gateway only. Any other origin gets the login
 * `hq login --server <it>` saved for it, or none: a token is never sent to a gateway that did
 * not mint it.
 */
export function tokenFor(server, { home, env = process.env } = {}) {
  if (home && sameServer(server, home.server)) return home.token || savedCredential(server, env)?.token || "";
  return savedCredential(server, env)?.token || "";
}

const endedAt = (value, now) => {
  if (value === null || value === undefined || value === "") return false;
  const ms = typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
  return Number.isFinite(ms) && ms <= now;
};

/** Every gateway this machine holds a sign-in for: [{server, login, agent, expires_at, expired}] (never the token). */
export function signedInServers(env = process.env, now = Date.now()) {
  return Object.entries(readSavedServers(env)).map(([server, c]) => ({
    server,
    login: c?.login ?? null,
    agent: c?.agent ?? null,
    expires_at: c?.expires_at ?? null,
    expired: endedAt(c?.expires_at, now),
  }));
}

/**
 * Asks each saved gateway whether it still knows this machine: [{server, login, signed_in, error?}].
 * `signed_in` is true or false, and null when the gateway could not be asked (a network failure is not a sign-out).
 */
export async function listSignIns({ env = process.env, fetch: f = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const out = [];
  for (const s of signedInServers(env)) {
    const token = savedCredential(s.server, env)?.token || "";
    let signed_in = null;
    let error = cleartextProblem(s.server) ?? undefined;
    if (!error) try {
      const res = await f(`${serverKey(s.server)}/auth/whoami`, {
        headers: { accept: "application/json", authorization: `Bearer ${token}` },
        // A redirect is the gateway's answer, not a place to take the token to.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 200) signed_in = true;
      else if (res.status === 401) signed_in = false;
      else error = `the server answered ${res.status}`;
    } catch (e) {
      error = e.message;
    }
    out.push({ server: s.server, login: s.login, signed_in, ...(error ? { error } : {}) });
  }
  return out;
}

// Client settings from the environment: GATEWAY_SERVER, GATEWAY_WORKSPACE,
// GATEWAY_AGENT, GATEWAY_ROOT, GATEWAY_TOKEN, GATEWAY_SESSION. Without
// GATEWAY_TOKEN the token saved by `hq login` for the server is used. Without
// GATEWAY_AGENT the agent comes from the token (or, on a server in open mode,
// is <user>@<host>).
export function clientOptions(env = process.env, cwd = process.cwd()) {
  const server = env.GATEWAY_SERVER || "http://127.0.0.1:9876";
  return {
    server,
    workspace: env.GATEWAY_WORKSPACE || "default",
    agent: env.GATEWAY_AGENT || "",
    root: env.GATEWAY_ROOT || cwd,
    token: env.GATEWAY_TOKEN || savedCredential(server, env)?.token || "",
    task: "",
    session: env.GATEWAY_SESSION || "",
    // "agent" when what runs this client is an agent's tool (the pod's wrapper and the agent runner
    // set GATEWAY_ROLE=agent): the client then acts only under an agent's identity, never a person's.
    role: env.GATEWAY_ROLE === "agent" ? "agent" : "",
  };
}

/**
 * The GitHub a sign-in talks to: github.com, or the host a person names (`--github-host ghe.acme.example`,
 * or a whole address; plain http only to this machine). Never the gateway's choice: the gateway only
 * says which one it expects, and a sign-in told another stops and says so.
 */
export function githubBase(host) {
  if (!host) return "https://github.com";
  const text = /^[a-z]+:\/\//i.test(host) ? host : `https://${host}`;
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new Error(`--github-host ${host} is not a host name`);
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.search || u.hash || !/^\/?$/.test(u.pathname)) {
    throw new Error(`--github-host ${host} is a host (ghe.example.com) or https://host, nothing more`);
  }
  if (cleartextProblem(u.origin)) throw new Error(`--github-host ${host} is plain http: GitHub is spoken to over https (http only on this machine)`);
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
export function scopeProblem(scope) {
  const wide = String(scope ?? "")
    .split(/[\s,]+/)
    .filter((s) => s && !SIGN_IN_SCOPES.includes(s));
  return wide.length ? `the gateway asks GitHub for ${wide.join(", ")}, more than a sign-in needs (at most: ${SIGN_IN_SCOPES.join(", ")}); not signing in` : null;
}

// GitHub's device flow (https://docs.github.com/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow):
// ask for a code, show it to the person, poll until they approve it.
/** How many polls in a row GitHub may leave unanswered before the sign-in gives up. */
const POLLS_UNANSWERED = 6;
export async function githubDeviceFlow({ clientId, githubUrl = "https://github.com", scope = "", onCode, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const post = async (p, form) => {
    const res = await timedFetch(`${githubUrl.replace(/\/+$/, "")}${p}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    if (!res.ok) throw Object.assign(new Error(`GitHub answered ${res.status} to ${p}`), { status: res.status });
    return res.json();
  };
  const code = await post("/login/device/code", { client_id: clientId, ...(scope ? { scope } : {}) });
  if (!code.device_code) throw new Error(`GitHub refused the device code request: ${code.error_description || code.error || "no device_code"}`);
  onCode?.(code.user_code, code.verification_uri);
  const given = Number(code.interval);
  let interval = Number.isFinite(given) && given >= 0 ? given : 5;
  const deadline = Date.now() + (Number(code.expires_in) || 900) * 1000;
  let unanswered = 0;
  while (Date.now() < deadline) {
    await sleep(interval * 1000);
    let t;
    try {
      t = await post("/login/oauth/access_token", {
        client_id: clientId,
        device_code: code.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      });
      unanswered = 0;
    } catch (error) {
      // The person is approving on another screen: a poll GitHub could not answer (a dropped connection, a 5xx) is asked again, a few times in a row.
      if (error.status !== undefined && error.status < 500) throw error;
      if (++unanswered >= POLLS_UNANSWERED) throw error;
      continue;
    }
    if (t.access_token) return t.access_token;
    if (t.error === "authorization_pending") continue;
    if (t.error === "slow_down") {
      interval = Number(t.interval) || interval + 5;
      continue;
    }
    throw new Error(t.error === "access_denied" ? "sign-in was cancelled on GitHub" : `GitHub sign-in failed: ${t.error_description || t.error}`);
  }
  throw new Error("the GitHub code expired before it was approved");
}

export const short = (sha) => (sha ? String(sha).slice(0, 10) : "-");
const firstLine = (s) => String(s ?? "").split("\n")[0].slice(0, 300);

// ---- git -----------------------------------------------------------------------

async function git(dir, ...args) {
  try {
    const { stdout } = await execFileP("git", args, {
      cwd: dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim();
  } catch (e) {
    const err = new Error((e.stderr || e.stdout || e.message || "").toString().trim());
    err.code = e.code;
    throw err;
  }
}
const tryGit = (dir, ...args) => git(dir, ...args).catch(() => null);
// The output as git wrote it (porcelain columns start with a space; -z names).
const tryGitRaw = (dir, ...args) =>
  execFileP("git", args, { cwd: dir, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 16 * 1024 * 1024 })
    .then((r) => r.stdout)
    .catch(() => null);

async function isAncestor(dir, a, b) {
  // true when a is an ancestor of b (or equal)
  try {
    await git(dir, "merge-base", "--is-ancestor", a, b);
    return true;
  } catch {
    return false;
  }
}

/**
 * A checkout's state, READ ONLY: no clone, no fetch, no merge -- what an
 * agent that works in live trees may report without touching them (the
 * chat agent: src/agent.mjs). Compared with the remote-tracking ref as last
 * fetched and with the head the workspace knows (`repo.head`).
 *   {head, branch, dirty, status, detail, ahead, behind}
 *   status: missing | off-branch | synced | ahead | behind | diverged | error
 *   ahead/behind: commits not pushed / commits the checkout lacks (0 when unknown)
 * `opts.ownBranch`: the branch an agent's own worktree is on (`agent/<label>`).
 */
export async function readRepoStatus(dir, repo = {}, opts = {}) {
  const out = { head: null, branch: null, dirty: false, status: "unknown", detail: null, ahead: 0, behind: 0 };
  try {
    if (!existsSync(path.join(dir, ".git"))) return { ...out, status: "missing", detail: `no checkout at ${dir}` };
    out.head = await tryGit(dir, "rev-parse", "--verify", "HEAD");
    out.branch = await tryGit(dir, "rev-parse", "--abbrev-ref", "HEAD");
    const porcelain = await tryGit(dir, "status", "--porcelain");
    // `git status` that fails is not a clean tree: an unreadable checkout is an error, never "synced".
    if (porcelain === null) return { ...out, status: "error", detail: "git could not read this checkout (git status failed)" };
    out.dirty = porcelain !== "";
    const changed = porcelain ? porcelain.split("\n").length : 0;
    const want = repo.branch || out.branch;
    // A checkout on `opts.ownBranch` is an agent's own worktree (agents.chat.worktrees): the branch is
    // its own by design, so it is not "off" the branch the workspace tracks. It is read against that
    // branch and says which one it is on. Any other checkout that is on another branch is off-branch.
    const own = !!opts.ownBranch && out.branch === opts.ownBranch && !!repo.branch && out.branch !== repo.branch;
    if (repo.branch && out.branch !== repo.branch && !own) {
      out.status = "off-branch";
      out.detail = `on ${out.branch}; the workspace tracks ${repo.branch}`;
    } else {
      const remote = await tryGit(dir, "rev-parse", "--verify", `refs/remotes/origin/${want}`);
      let ahead = 0;
      let behind = 0;
      if (remote && out.head) {
        const counts = await tryGit(dir, "rev-list", "--left-right", "--count", `HEAD...${remote}`);
        [ahead, behind] = (counts || "0\t0").split(/\s+/).map((n) => Number(n) || 0);
      }
      // A head the workspace knows and this checkout lacks or trails.
      if (repo.head && out.head && repo.head !== out.head && (await tryGit(dir, "cat-file", "-e", `${repo.head}^{commit}`)) !== null) {
        if (await isAncestor(dir, out.head, repo.head)) behind = Math.max(behind, Number(await tryGit(dir, "rev-list", "--count", `HEAD..${repo.head}`)) || 1);
      }
      out.status = ahead && behind ? "diverged" : ahead ? "ahead" : behind ? "behind" : "synced";
      out.ahead = ahead;
      out.behind = behind;
      const parts = [];
      if (own) parts.push(`on ${out.branch}`);
      if (ahead) parts.push(own ? `${ahead} not in ${want}` : `${ahead} unpushed`);
      if (behind) parts.push(`${behind} behind`);
      if (out.dirty) parts.push(`${changed} changed file(s)`);
      if (!remote) parts.push("never fetched");
      out.detail = parts.join(", ") || null;
    }
    return out;
  } catch (e) {
    return { ...out, status: "error", detail: firstLine(e.message) };
  }
}

/**
 * Lines added and removed between two commits of a checkout (`git diff
 * --shortstat`, one line however large the range; a binary file counts 0). Null when git cannot say -- a commit
 * the checkout does not have.
 */
export async function diffLines(dir, from, to) {
  const out = await tryGit(dir, "diff", "--shortstat", from, to);
  if (out === null) return null;
  // " 3 files changed, 12 insertions(+), 4 deletions(-)" -- either part may be absent.
  return { added: Number(/(\d+) insertions?\(\+\)/.exec(out)?.[1]) || 0, removed: Number(/(\d+) deletions?\(-\)/.exec(out)?.[1]) || 0 };
}

/**
 * The paths two commits of a checkout differ in (`git diff --name-only`, names verbatim). Null when git
 * cannot say -- a commit the checkout does not have.
 */
export async function diffFiles(dir, from, to) {
  const out = await tryGitRaw(dir, "diff", "--name-only", "--no-renames", "-z", from, to);
  return out === null ? null : out.split("\0").filter(Boolean);
}

// ---- the client ------------------------------------------------------------------

export function createClient(options, { log = () => {} } = {}) {
  const o = { ...options, root: path.resolve(options.root) };
  const origin = o.server.replace(/\/+$/, "");
  const base = `${origin}/w/${encodeURIComponent(o.workspace)}`;
  // A folder is an address only on a server of this machine (a local one, the tests): the list a
  // remote server holds is data someone else wrote, and git must never read it as an option.
  const loopback = (() => {
    try {
      return isLoopback(new URL(origin).hostname);
    } catch {
      return false;
    }
  })();
  // The name first: it becomes a folder under the root, so nothing is built from a name that fails.
  const specProblem = (repo) => repoNameProblem(repo.name) || repoUrlProblem(repo.url, { local: loopback }) || branchProblem(repo.branch);

  // The agent this client acts as: GATEWAY_AGENT, else the token's agent,
  // else (no token, open server) <user>@<host>.
  async function agentId() {
    if (o.agent) return o.agent;
    if (o.token) {
      const r = await rootApi("GET", "/auth/whoami");
      if (!r.ok) throw new GatewayError(r.status, r.data);
      o.agent = r.data.agent;
    } else {
      o.agent = defaultAgent();
    }
    return o.agent;
  }
  const me = async () => `agent=${encodeURIComponent(await agentId())}`;

  // Who the token says it is (the server's answer, whatever GATEWAY_AGENT claims), else the name
  // an open server is given.
  async function identity() {
    if (!o.token) return agentId();
    const r = await request(`${origin}/auth/whoami`, "GET", undefined, o.token);
    if (!r.ok) throw new GatewayError(r.status, r.data);
    return r.data.agent;
  }
  // An agent's tool acts as an agent or not at all: a person's identity is refused before the first
  // call that would use it. Checked once; a refusal is remembered, so every later call refuses too.
  async function requireAgent() {
    const id = await identity();
    if (!isAgentIdentity(id)) throw new PersonRefused(id);
    return id;
  }
  let asAgent = null;
  // Asked outside any one call's cancellation: the answer is kept for every later call.
  // A person's identity is a standing refusal and stays; a failure to ask (the server is down, the
  // sign-in ran out) is asked again by the next call.
  const guard = () => {
    if (o.role !== "agent") return undefined;
    const asked = (asAgent ??= cancellation.exit(requireAgent));
    asked.catch((e) => {
      if (!(e instanceof PersonRefused) && asAgent === asked) asAgent = null;
    });
    return asked;
  };

  async function rootApi(method, p, body, token = o.token) {
    await guard();
    return request(origin + p, method, body, token);
  }
  async function api(method, p, body) {
    await guard();
    return request(base + p, method, body, o.token);
  }
  // `secret`: the bearer is a token (this client's, or one saved for another gateway), not the name an
  // open server takes as its bearer; a token is sent over https only, or over http to this machine.
  async function request(url, method, body, token, { secret = !!token && token === o.token } = {}) {
    const headers = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await timedFetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      secret,
      // A call its caller cancelled ends here, a long poll included (see `cancellation`).
      signal: cancellation.getStore(),
    });
    const ct = res.headers.get("content-type") || "";
    const data = ct.includes("json") ? await res.json() : await res.text();
    return { ok: res.ok, status: res.status, data };
  }
  // A board of this gateway (src/board/routes.ts): the open board protocol under /b/<board>. The board
  // is options.board, else GATEWAY_BOARD, else the workspace's name. On an open server the
  // bearer is the caller's name.
  const boardName = () => String(o.board || process.env.GATEWAY_BOARD || o.workspace).toLowerCase();
  const boardRefusal = (r) => {
    const e = r.data?.error;
    return new GatewayError(r.status, typeof e === "object" && e ? { code: e.code, detail: e.message, error: e.message, hint: e.hint } : r.data);
  };
  async function board(method, p, body) {
    await guard();
    const token = o.token || openName(await agentId());
    const r = await request(`${origin}/b/${encodeURIComponent(boardName())}${p}`, method, body, token);
    if (r.ok) return r.data;
    throw boardRefusal(r);
  }
  // A board named by its address (a name of this gateway, `name@https://host`, or `https://host/b/name`): the
  // same calls as `board`, aimed at the gateway the address names. Another gateway is spoken to with the login
  // saved for IT (`hq login --server <it>`) and nothing else: this client's own token never leaves its
  // own gateway. An agent's tool (`agentOnly`, or GATEWAY_ROLE=agent) acts there only as an agent.
  function boardAt(address, { agentOnly = false } = {}) {
    const t = parseBoardAddress(address, { server: origin });
    if (t.home) {
      const name = t.board;
      return {
        server: origin,
        board: name,
        async call(method, p, body) {
          await guard();
          const token = o.token || openName(await agentId());
          const r = await request(`${origin}/b/${encodeURIComponent(name)}${p}`, method, body, token);
          if (r.ok) return r.data;
          throw boardRefusal(r);
        },
      };
    }
    const there = t.server;
    let who = null; // the identity there, asked once
    return {
      server: there,
      board: t.board,
      async call(method, p, body) {
        const token = tokenFor(there, { home: { server: origin, token: "" }, env: process.env });
        if (agentOnly || o.role === "agent") {
          if (!token) throw new Error(`this tool acts on ${there} as an agent, and holds no agent token for it`);
          who ??= await request(`${there}/auth/whoami`, "GET", undefined, token, { secret: true }).then((r) => {
            if (!r.ok) throw new GatewayError(r.status, r.data);
            return r.data.agent;
          });
          if (!isAgentIdentity(who)) throw new PersonRefused(who);
        }
        const bearer = token || openName(o.agent);
        const r = await request(`${there}/b/${encodeURIComponent(t.board)}${p}`, method, body, bearer, { secret: !!token });
        if (r.ok) return r.data;
        if (!token && (r.status === 401 || r.status === 403)) {
          throw new Error(`${there} did not accept this machine: sign in to it first with \`hq login --server ${there}\``);
        }
        throw boardRefusal(r);
      },
    };
  }
  // The scoped client a tool call runs on when it names a board: `board(method, path, body)` as everywhere.
  const forBoard = (address, opts) => {
    const at = boardAt(address, opts);
    return { board: (method, p, body) => at.call(method, p, body), server: at.server, boardName: at.board };
  };
  // A board path's raw bytes (an attachment): {ok, status, type, bytes}.
  async function boardBytes(p) {
    await guard();
    const token = o.token || openName(await agentId());
    const res = await timedFetch(`${origin}/b/${encodeURIComponent(boardName())}${p}`, { headers: { authorization: `Bearer ${token}` }, secret: !!o.token, timeoutMs: 5 * 60_000 });
    return { ok: res.ok, status: res.status, type: res.headers.get("content-type") || "", bytes: Buffer.from(await res.arrayBuffer()) };
  }
  // A workspace path's raw bytes (a chat file): {ok, status, type, bytes}.
  async function bytes(p) {
    await guard();
    const headers = {};
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    const res = await timedFetch(base + p, { headers, secret: !!o.token, timeoutMs: 5 * 60_000 });
    return { ok: res.ok, status: res.status, type: res.headers.get("content-type") || "", bytes: Buffer.from(await res.arrayBuffer()) };
  }
  async function call(method, p, body) {
    const r = await api(method, p, body);
    if (!r.ok) throw new GatewayError(r.status, r.data);
    return r.data;
  }
  const qs = (params) =>
    Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && v !== "" && v !== false)
      .map(([k, v]) => `${k}=${encodeURIComponent(v === true ? "1" : v)}`)
      .join("&");

  // -- sync --

  // How each repository's head stands against the workspace's, as this client last read it
  // (src/repo-head-lifecycle.mjs): what decides whether a sync may publish.
  const heads = new Map();
  const moveHead = (name, event) => {
    const r = transition(REPO_HEAD, heads.get(name) ?? REPO_HEAD.initial, event);
    if (r.ok) heads.set(name, r.state);
    return r;
  };
  // What `sha` (origin's head) is to the workspace's `serverHead`, read in this clone:
  // ahead (descends from it, or the workspace has none), same, behind (an ancestor of it) or diverged
  // (neither, or the workspace's head is not in this clone at all, after a fetch that worked: origin
  // no longer has it).
  async function relation(dir, serverHead, sha) {
    if (!serverHead) return "ahead";
    if (serverHead === sha) return "same";
    if ((await tryGit(dir, "cat-file", "-e", `${serverHead}^{commit}`)) === null) return "diverged";
    if (await isAncestor(dir, serverHead, sha)) return "ahead";
    if (await isAncestor(dir, sha, serverHead)) return "behind";
    return "diverged";
  }

  async function syncRepo(repo) {
    const out = { head: null, branch: null, dirty: false, status: "unknown", detail: null, publish: null };
    try {
      const bad = specProblem(repo);
      if (bad) {
        out.status = "error";
        out.detail = `not syncing ${JSON.stringify(String(repo.name))}: ${bad}`;
        return out;
      }
      const dir = path.join(o.root, repo.name);
      if (!existsSync(path.join(dir, ".git"))) {
        if (existsSync(dir) && readdirSync(dir).length) {
          out.status = "error";
          out.detail = `${dir} exists and is not a git repo`;
          return out;
        }
        log(`${repo.name}: cloning ${repo.url} (${repo.branch})`);
        await git(o.root, "clone", "--quiet", "--branch", repo.branch, "--end-of-options", repo.url, dir);
      }
      // A head is published only from a fetch that worked: after a failed one the remote-tracking
      // ref is whatever it was, and may be older than what the workspace already knows.
      let fetched = true;
      try {
        await git(dir, "fetch", "--quiet", "--end-of-options", "origin", repo.branch);
      } catch (e) {
        fetched = false;
        out.detail = `fetch failed: ${firstLine(e.message)}`;
      }
      const remote = await tryGit(dir, "rev-parse", "--verify", `refs/remotes/origin/${repo.branch}`);
      out.head = await tryGit(dir, "rev-parse", "--verify", "HEAD");
      out.branch = await tryGit(dir, "rev-parse", "--abbrev-ref", "HEAD");
      out.dirty = (await tryGit(dir, "status", "--porcelain", "--untracked-files=no")) !== "";

      // Which commit should this checkout be at?
      let target = repo.head;
      const haveServerHead = repo.head ? (await tryGit(dir, "cat-file", "-e", `${repo.head}^{commit}`)) !== null : false;
      if (remote) {
        if (!repo.head || !haveServerHead || (await isAncestor(dir, repo.head, remote))) target = remote;
        if (!fetched) {
          moveHead(repo.name, "fetch_failed");
        } else {
          const seen = await relation(dir, repo.head, remote);
          const next = moveHead(repo.name, seen);
          // we know a newer remote head than the server does, and it descends from the server's
          if (next.ok && next.effects.includes("publish") && remote !== repo.head) out.publish = remote;
          else if (seen === "behind" || seen === "diverged") log(`${repo.name}: origin/${repo.branch} is ${seen} the workspace's head ${short(repo.head)}: not publishing it`);
        }
      }
      if (!target) {
        out.status = "error";
        out.detail = out.detail || "no remote branch and no known head";
        return out;
      }
      if (out.branch !== repo.branch) {
        out.status = "off-branch";
        out.detail = `checked out ${out.branch}, workspace tracks ${repo.branch}`;
        return out;
      }
      if (out.head === target) {
        out.status = "synced";
        return out;
      }
      if (await isAncestor(dir, target, out.head)) {
        const n = await tryGit(dir, "rev-list", "--count", `${target}..HEAD`);
        out.status = "ahead";
        out.detail = `${n} unpushed commit(s)`;
        return out;
      }
      if (await isAncestor(dir, out.head, target)) {
        try {
          await git(dir, "merge", "--ff-only", "--quiet", target);
          const n = await tryGit(dir, "rev-list", "--count", `${out.head}..${target}`);
          log(`${repo.name}: fast-forwarded ${short(out.head)} -> ${short(target)} (${n} commit(s))`);
          out.head = target;
          out.status = "synced";
        } catch (e) {
          out.status = "blocked";
          out.detail = `fast-forward refused: ${firstLine(e.message)}`;
        }
        return out;
      }
      out.status = "diverged";
      out.detail = `local ${short(out.head)} and target ${short(target)} have both moved; rebase or merge by hand`;
      return out;
    } catch (e) {
      out.status = "error";
      out.detail = firstLine(e.message);
      return out;
    }
  }

  // `expect` is the head this client READ: the workspace refuses when it moved since, so a view that
  // is out of date never overwrites a newer one. `force` is a person saying the move back is meant.
  async function publishHead(repo, sha, { force = false } = {}) {
    const bad = repoNameProblem(repo.name);
    if (bad) throw new Error(bad);
    const dir = path.join(o.root, repo.name);
    const message = await tryGit(dir, "log", "-1", "--format=%s", sha);
    const agent = await agentId();
    const provenance = o.session ? { session: o.session, agent } : undefined;
    return api("POST", `/repos/${seg(repo.name)}/head`, { sha, agent, message, provenance, expect: repo.head ?? null, ...(force ? { force: true } : {}) });
  }

  async function heartbeat(repos, client = "gateway") {
    return api("POST", `/agents/${encodeURIComponent(await agentId())}/heartbeat`, {
      info: { root: o.root, host: hostname(), pid: process.pid, client, task: o.task || undefined, session: o.session || undefined },
      repos,
    });
  }

  // Sync every repo once: clone, fetch, fast-forward, publish newer heads, heartbeat.
  async function syncOnce() {
    const state = await call("GET", "/");
    const report = {};
    for (const repo of state.repos) {
      stopIfCancelled();
      const r = await syncRepo(repo);
      if (r.publish) {
        // What the workspace answered, or why it could not be asked: either way the report says so,
        // and the next repository and the heartbeat still go.
        const res = await publishHead(repo, r.publish).catch((e) => ({ ok: false, status: 0, data: { error: { message: firstLine(e.message) } } }));
        if (res.ok && res.data.changed) log(`${repo.name}: published head ${short(r.publish)}`);
        else if (res.status === 409) {
          // The head moved since this sync read it: whoever moved it saw something newer. Read again next time.
          moveHead(repo.name, "moved");
          log(`${repo.name}: the head moved meanwhile (${res.data?.code ?? 409}); not overwriting it`);
        } else if (!res.ok) {
          r.publishError = `${res.status || "offline"} ${res.data?.code ?? res.data?.error?.code ?? res.data?.error?.message ?? ""}`.trim();
          log(`${repo.name}: the workspace did not take the head (${r.publishError})`);
        }
      }
      const { publish, ...rest } = r;
      // A name the server sent is a key here: defined, never assigned (`__proto__` is a name too).
      Object.defineProperty(report, String(repo.name), { value: rest, enumerable: true, configurable: true, writable: true });
      log(`${repo.name}: ${rest.status}${rest.dirty ? " (dirty)" : ""}${rest.detail ? " - " + rest.detail : ""}`);
    }
    const hb = await heartbeat(report);
    if (!hb.ok) log(`heartbeat failed: ${hb.status}`);
    return report;
  }

  // After `git push`: fetch and tell the workspace the remote head of each repo.
  async function publish(names = [], { force = false } = {}) {
    const state = await call("GET", "/");
    const list = names.length ? names : state.repos.map((r) => r.name);
    const out = [];
    for (const name of list) {
      stopIfCancelled();
      const repo = state.repos.find((r) => r.name === name);
      if (!repo) throw new Error(`no such repo in workspace: ${name}`);
      const bad = specProblem(repo);
      if (bad) throw new Error(`${name}: ${bad}`);
      const dir = path.join(o.root, name);
      try {
        await git(dir, "fetch", "--quiet", "--end-of-options", "origin", repo.branch);
      } catch (e) {
        throw new Error(`${name}: fetch failed: ${firstLine(e.message)}`);
      }
      const sha = await tryGit(dir, "rev-parse", "--verify", `refs/remotes/origin/${repo.branch}`);
      if (!sha) throw new Error(`${name}: origin/${repo.branch} not found; push first`);
      if (!force) {
        const seen = await relation(dir, repo.head, sha);
        moveHead(name, seen);
        if (seen === "behind" || seen === "diverged") {
          throw new Error(
            `${name}: origin/${repo.branch} (${short(sha)}) does not descend from the head the workspace knows (${short(repo.head)}): ${seen === "behind" ? "it is behind it" : "they have diverged"}. Fetch again, or \`hq pod publish ${name} --force\` if going back is what you mean`,
          );
        }
      }
      const r = await publishHead(repo, sha, { force });
      if (!r.ok) throw new GatewayError(r.status, r.data);
      out.push({ repo: name, head: r.data.head, changed: r.data.changed, provenance: r.data.provenance ?? null });
    }
    return out;
  }

  // -- sign-in --

  // `signIn` calls are the way in (the sign-in config, the exchange, whoami): they act as nobody yet,
  // so they are not held to an agent's identity. The token calls are.
  async function authCall(method, p, body, token, { signIn = false, secret } = {}) {
    const r = signIn ? await request(origin + p, method, body, token ?? o.token, secret === undefined ? undefined : { secret }) : await rootApi(method, p, body, token);
    if (!r.ok) throw new GatewayError(r.status, r.data);
    return r.data;
  }

  return {
    options: o,
    api,
    bytes,
    call,
    agentId,
    identity,
    requireAgent,
    authConfig: () => authCall("GET", "/auth/config", undefined, undefined, { signIn: true }),
    // Exchange a GitHub token for a gateway token. The GitHub token is not kept, and goes over https only.
    exchangeGithubToken: (githubToken, agent) => authCall("POST", "/auth/token", { github_token: githubToken, agent: agent || undefined }, "", { signIn: true, secret: true }),
    whoami: () => authCall("GET", "/auth/whoami", undefined, undefined, { signIn: true }),
    agentToken: (agent, ttlDays) => authCall("POST", "/auth/agent-token", { agent, ttl_days: ttlDays || undefined }),
    listTokens: () => authCall("GET", "/auth/tokens"),
    revokeToken: (id) => authCall("DELETE", `/auth/tokens/${seg(id)}`),
    // The kill switch: every token of the person's agents on this gateway. A person's call; the gateway refuses an agent's.
    revokeAgentTokens: () => authCall("DELETE", "/auth/tokens"),
    heartbeat,
    syncOnce,
    // Every workspace repo checked out under DIR, read only (readRepoStatus).
    repoStatus: async (dir = o.root, opts = {}) => {
      const state = await call("GET", "/");
      const report = {};
      for (const repo of state.repos) {
        // A name that is not a folder name is not read: no path is built from it.
        if (repoNameProblem(repo.name)) continue;
        const d = path.join(dir, repo.name);
        if (existsSync(d)) report[repo.name] = await readRepoStatus(d, repo, opts);
      }
      return report;
    },
    publish,
    // The code one's own agent asked for on the board (apps/gateway/src/workspace/agent-login.ts): the caller is its owner.
    // The code is kept for the agent that asked (the author of the asking message), not for every
    // agent of the owner: that agent is named in the path when the message says who wrote it.
    submitAgentLogin: async (ask, secret) => {
      const asking = await board("GET", `/messages/${seg(ask)}`).catch(() => null);
      // A reply's id answers with its thread: the asking message is the one with this id.
      const by = [asking?.message, ...(asking?.replies ?? [])].find((m) => m?.id === ask)?.by;
      const login = String(by?.principal ?? "").replace(/^gateway:user:/, "");
      const who = login && by?.profile ? `${login}.${by.profile}` : (await agentId()).split(".")[0];
      // On an open server the caller is who it says (`as`); with a token the token says.
      const as = o.token ? "" : `?as=${encodeURIComponent(await agentId())}`;
      return call("POST", `/agents/${seg(who)}/login${as}`, { ask, secret });
    },
    board,
    forBoard,
    boardBytes,
    boardName,
    state: () => call("GET", "/"),
    summary: () => call("GET", "/summary"),
    addRepo: (name, url, branch = "main") => call("PUT", `/repos/${seg(name)}`, { url, branch }),
    removeRepo: (name) => call("DELETE", `/repos/${seg(name)}`),
    peers: async (repo) => call("GET", `/peers?${await me()}${repo ? `&repo=${encodeURIComponent(repo)}` : ""}`),
    // Incoming hooks (src/hooks.js): a person lets an app post into one channel of the workspace's board.
    createHook: async ({ channel, name }) => call("POST", `/hooks?as=${encodeURIComponent(await agentId())}`, { channel, name }),
    listHooks: async () => call("GET", `/hooks?as=${encodeURIComponent(await agentId())}`),
    revokeHook: async (id) => call("DELETE", `/hooks/${seg(id)}?as=${encodeURIComponent(await agentId())}`),
    events: ({ since = 0, wait = 0, types } = {}) =>
      call("GET", `/events?${qs({ since: String(since), wait: wait ? String(wait) : undefined, types: types?.length ? types.join(",") : undefined })}`),
    leave: async () => call("DELETE", `/agents/${encodeURIComponent(await agentId())}`),
    // The socket's address. A signed-in client asks for a single-use ticket first (a token never goes
    // in a URL), so every connection, a reconnect included, asks again.
    wsUrl: async () => {
      let ticket = "";
      if (o.token) {
        const r = await rootApi("POST", "/auth/ws-ticket", { workspace: o.workspace });
        if (!r.ok) throw new GatewayError(r.status, r.data);
        ticket = `&ticket=${encodeURIComponent(r.data.ticket)}`;
      }
      return base.replace(/^http/, "ws") + `/ws?${await me()}` + ticket;
    },
  };
}
