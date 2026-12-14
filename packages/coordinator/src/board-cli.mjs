// `hq board ...`: the boards of a gateway from the command line.
//
// Some verbs are this CLI's own, because they are about the gateway and not about one board, or
// because a lead needs to hand work over and hear back: `list`, `create <name>`, `url`, `task
// create|complete` and `review open|revise|list|show` (a pushed range the workspace reviews:
// src/review.mjs). Their options are in the verb table (src/verbs.mjs) and read strict. Every other
// verb is the upstream board CLI's (`@vercel/board`, the `vb` command), run AS IT IS with the board's
// URL and the gateway login this CLI already holds, so its verbs, flags, output and exit codes are the
// upstream's, not a copy of them:
//
//   hq board post dev "on it"          hq board read dev
//   hq board tasks create work "..."   hq board tasks claim work
//   hq board help                      every verb it has
//
// Our options (`board` in src/verbs.mjs) are read directly after `board`, up to the first word that is
// not one of them: past it, every word, flags included, belongs to the upstream verb.
//
// Which board: --board NAME, else GATEWAY_BOARD, else the workspace's name. A person in two teams signs
// in to each team's gateway (`hq login --server https://api.acme.example`) and names a board on the
// other one by its address: `--board ops@https://api.acme.example`, or the address `board url` prints
// (`--board https://api.acme.example/b/ops`). Each gateway is spoken to with its own login only.
// `board list --all` lists the boards of every gateway this machine is signed in to. `board list --gateway` asks the
// gateway itself (experimental: gateway.peers) for its own boards and for its peers', each with what waits on you.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, openName, savedCredential, serverKey, signedInServers, timedFetch, tokenFor } from "./client.mjs";
import { cleartextProblem, parseBoardAddress, sameServer } from "./gateways.mjs";
import { runReview } from "./review.mjs";
import { stripControls } from "./status-osc.mjs";
import { UsageError, VERBS, findVerb, parseLeading, parseVerb, synopsis, usageOf } from "./verbs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const BOARD_PACKAGE = "@vercel/board";
export { openName };

/**
 * The upstream version this CLI is tested with: this package's `config.board`, which root tests hold
 * equal to the exact dependency of packages/hq and of the gateway, and to the base image's
 * BOARD_CLI_VERSION (tests/cli-package.test.ts).
 */
export function boardVersion() {
  return JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")).config?.board ?? "";
}

/**
 * Reads the words after `board`: our options before the verb, then either one of our own verbs (its
 * options read strict, `board review open --repo x`) or the upstream's words, untouched.
 * -> {own, verb, positionals, help, args}: `verb` is the table's path (`board list`), or `board` for the
 * upstream's, whose words are `args`. Throws UsageError (src/verbs.mjs).
 */
export function parseBoardArgs(words) {
  const lead = parseLeading("board", words);
  if (lead.values.help) return { own: lead.values, verb: "board", positionals: [], help: true, args: [] };
  const found = findVerb(["board", ...lead.rest]);
  if (found.path === "board") return { own: lead.values, verb: "board", positionals: [], help: false, args: lead.rest };
  if (!found.entry) throw new UsageError(found.rest[0] && !found.rest[0].startsWith("-") ? `unknown verb: ${found.path} ${found.rest[0]}` : `hq ${found.path} needs a verb`, found.path);
  const { values, positionals, help } = parseVerb(found.path, found.rest);
  return { own: { ...lead.values, ...values }, verb: found.path, positionals, help, args: lead.rest };
}

/** Where the upstream CLI is: installed beside this package, else a `vb` on PATH (a pod's image has one). */
export function findBoardCli(env = process.env) {
  try {
    const pkg = createRequire(import.meta.url).resolve(`${BOARD_PACKAGE}/package.json`);
    return { command: process.execPath, prefix: [path.join(path.dirname(pkg), "dist", "cli.mjs")] };
  } catch {
    /* not installed beside this CLI */
  }
  const found = spawnSync("vb", ["--version"], { env, stdio: "ignore" });
  if (!found.error && found.status === 0) return { command: "vb", prefix: [] };
  return null;
}

/** What a task's completion body may hold, in bytes: the gateway refuses more, and so does this CLI before it sends. */
export const BODY_MAX_BYTES = 64 * 1024;
/** The exit code of `task create --wait` that ran out of time: the one `timeout(1)` uses. */
export const EXIT_TIMEOUT = 124;
const WAIT_DEFAULT_S = 1800;
const POLL_S = 25;

/** A text given on the command line, or `@file` for the contents of a file. */
function textOf(value, what) {
  if (!value.startsWith("@")) return value;
  try {
    return readFileSync(value.slice(1), "utf8");
  } catch (e) {
    throw new Error(`${what}: cannot read ${value.slice(1)}: ${e.code ?? e.message}`);
  }
}

const bytesOf = (text) => Buffer.byteLength(text, "utf8");

/** One call to a board: the answer's JSON, or an Error carrying the board's own words and status. */
async function boardCall(url, token, method, route, body, secret = true) {
  const res = await timedFetch(`${url}${route}`, {
    method,
    headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    secret,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(data?.error?.message ?? data?.message ?? `the board answered ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

/**
 * `task create <channel> <text> [--to AGENT] [--wait [--timeout S]] [--json]`. Makes a task, assigned to one of
 * the caller's own agents with --to (`claude` or `alice.claude`). With --wait it then waits on the board's own
 * event feed (a long poll after the cursor read before the task was made) until the task completes, fails or is
 * canceled, and prints the completion body. Exit 0 completed, 1 failed or canceled, 124 out of time, 2 misuse.
 */
async function taskCreate(flags, pos, { url, token, secret, stdout, stderr }) {
  const call = (method, route, body) => boardCall(url, token, method, route, body, secret);
  let seconds = WAIT_DEFAULT_S;
  if (flags.timeout !== undefined) {
    seconds = Number(flags.timeout);
    if (!flags.wait || !(seconds > 0)) {
      stderr.write(`error: --timeout is a number of seconds above 0, and goes with --wait\n\n${usageOf("board task create")}\n`);
      return 2;
    }
  }
  const [channel, rawText] = pos;
  const text = textOf(rawText, "text");
  const body = { channel, text };
  if (flags.to) {
    const me = await call("GET", "/me");
    const given = String(flags.to);
    let actor = given;
    if (!given.includes(":")) {
      const owner = String(me.handle ?? "").split("/")[0];
      const profile = given.includes("+") ? given.split("+").pop() : owner && given.startsWith(`${owner}.`) ? given.slice(owner.length + 1) : given;
      actor = `${me.principal}+${profile}`;
    }
    body.for = actor;
  }
  const cursor = flags.wait ? (await call("GET", "/events?last=1")).cursor : undefined;
  const made = (await call("POST", "/tasks", body)).task;
  if (!flags.wait) {
    stdout.write(flags.json ? `${JSON.stringify({ id: made.id, state: made.task.state, for: made.task.for })}\n` : `${made.id}\n`);
    return 0;
  }
  stderr.write(`hq: task #${made.id} made${body.for ? ` for ${body.for}` : ""}; waiting up to ${seconds}s\n`);
  const deadline = Date.now() + seconds * 1000;
  let after = cursor;
  let backoff = 1;
  for (;;) {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    if (left <= 0) {
      stderr.write(`error: timed out after ${seconds}s: task #${made.id} has not finished (it stays on the board)\n`);
      return EXIT_TIMEOUT;
    }
    const polled = Date.now();
    try {
      after = (await call("GET", `/events?re=${encodeURIComponent(made.id)}&after=${encodeURIComponent(after)}&wait=${Math.min(POLL_S, left)}`)).cursor ?? after;
    } catch (e) {
      stderr.write(`hq: warning: ${e.message}; trying again\n`);
      await sleep(Math.min(backoff, 10) * 1000);
      backoff *= 2;
    }
    const now = (await call("GET", `/messages/${encodeURIComponent(made.id)}`)).message;
    const state = now?.task?.state;
    if (state === "completed") {
      const result = now.task.result ?? "";
      stdout.write(flags.json ? `${JSON.stringify({ id: made.id, state, body: result })}\n` : result ? `${result.endsWith("\n") ? result : `${result}\n`}` : "");
      return 0;
    }
    if (state === "failed" || state === "canceled") {
      const reason = now.task.reason ?? "";
      if (flags.json) stdout.write(`${JSON.stringify({ id: made.id, state, reason })}\n`);
      stderr.write(`error: task #${made.id} ${state}${reason ? `: ${reason}` : ""}\n`);
      return 1;
    }
    // A feed that answered at once with nothing new must not become a busy loop.
    if (Date.now() - polled < 200) await sleep(200);
  }
}

/** `task complete <id> --body <text|@file>`: the upstream `tasks complete` with the body as its result, refused over 64 KB. */
function taskComplete(flags, pos, stderr) {
  const body = textOf(flags.body, "body");
  if (bytesOf(body) > BODY_MAX_BYTES) {
    stderr.write(`error: body: a completion body is at most ${BODY_MAX_BYTES.toLocaleString("en-US")} bytes (64 KB), this one is ${bytesOf(body).toLocaleString("en-US")}\n`);
    return { code: 2 };
  }
  return { args: ["tasks", "complete", pos[0], ...(body ? [body] : [])] };
}

/** One call to the gateway itself. `secret`: the bearer is a token (not an open server's name), sent over https only. */
async function ours(method, url, token, body, secret = false) {
  const res = await timedFetch(url, {
    method,
    headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    secret,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(data?.error?.message ?? `the server answered ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

/** One gateway's boards, each as it came with the gateway it is on: `{server, ...board}`. */
async function boardsOf(server, token, secret) {
  return (await ours("GET", `${serverKey(server)}/b`, token, undefined, secret)).boards.map((b) => ({ server: serverKey(server), ...b }));
}

/**
 * `board list --all`: the boards of the default gateway and of every gateway this machine is signed in to, one
 * JSON line each with the gateway it is on (`server`). A gateway that cannot be read is said on stderr, with
 * what to do, and the others are still listed; the exit code is 1 when any could not be.
 */
async function listAll({ server, o, env, stdout, stderr }) {
  const targets = new Map([[serverKey(server), o.token || ""]]);
  for (const s of signedInServers(env)) {
    if (!sameServer(s.server, server)) targets.set(serverKey(s.server), tokenFor(s.server, { env }));
  }
  let failed = 0;
  for (const [there, token] of targets) {
    try {
      for (const b of await boardsOf(there, token || openName(o.agent), !!token)) stdout.write(`${JSON.stringify(b)}\n`);
    } catch (e) {
      failed += 1;
      const why = e.status === 401 || e.status === 403 ? `not signed in (sign in again with \`hq login --server ${there}\`)` : e.message;
      stderr.write(`error: ${there}: ${why}\n`);
    }
  }
  return failed ? 1 : 0;
}

/**
 * `board list --gateway`: the boards of this gateway and, through it, of the peers it talks to (`GET /auth/summary` and
 * `/auth/summary/peers`): one JSON line per board `{gateway, name, newest, mentions, asks}`, a board of a peer that did not
 * answer just now carrying `stale: true` and `age_s`. A peer that cannot be read is said on stderr with its reason and is
 * NOT a failure: the list is the answer, and the exit code is 1 only when this gateway itself cannot be read.
 */
async function listGateway({ server, o, stdout, stderr }) {
  const token = o.token || openName(o.agent);
  const secret = !!o.token;
  let home;
  let peers;
  try {
    const list = await ours("GET", `${server}/auth/gateways`, token, undefined, secret);
    home = { id: list.id ?? "", boards: (await ours("GET", `${server}/auth/summary`, token, undefined, secret)).boards };
    peers = (await ours("GET", `${server}/auth/summary/peers`, token, undefined, secret)).peers;
  } catch (e) {
    const why = e.status === 401 || e.status === 403 ? `not signed in (sign in again with \`hq login --server ${server}\`)` : e.message;
    stderr.write(`error: ${server}: ${why}\n`);
    return 1;
  }
  for (const b of home.boards) stdout.write(`${JSON.stringify({ gateway: home.id, ...b })}\n`);
  for (const row of Array.isArray(peers) ? peers : []) {
    const stale = row.status === "stale";
    for (const b of row.boards ?? []) stdout.write(`${JSON.stringify({ gateway: row.peer, ...b, ...(stale ? { stale: true, age_s: row.age_s } : {}) })}\n`);
    if (row.status === "ok") continue;
    const age = stale ? `, last answer ${row.age_s} s ago` : "";
    stderr.write(`hq: ${row.peer}: ${stale ? "not answering" : row.status}: ${row.reason ?? ""}${row.detail ? ` (${row.detail})` : ""}${age}\n`);
  }
  return 0;
}

// A terminal sends Ctrl-C and Ctrl-\\ to the whole foreground group, the upstream CLI included: this
// process ignores them while it runs and lets the CLI decide (as hq does, packages/hq/src/hq.mjs). What
// is sent to this process alone (a supervisor's SIGTERM, a hang-up) is passed on.
const FROM_TERMINAL = ["SIGINT", "SIGQUIT"];
const FORWARDED = process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];

/** Runs the upstream CLI in the foreground; resolves to its exit code (128 + n for a signal). */
function runUpstream(cli, args, env, stderr) {
  // The token travels in the child's environment, never on its command line.
  const child = spawn(cli.command, [...cli.prefix, ...args], { stdio: "inherit", env });
  const handlers = [...FROM_TERMINAL.map((sig) => [sig, () => {}]), ...FORWARDED.map((sig) => [sig, () => child.kill(sig)])];
  for (const [sig, h] of handlers) process.on(sig, h);
  return new Promise((resolve) => {
    const done = (code) => {
      for (const [sig, h] of handlers) process.off(sig, h);
      resolve(code);
    };
    child.on("error", (e) => {
      stderr.write(`error: ${e.message}\n`);
      done(1);
    });
    child.on("exit", (code, signal) => done(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1)));
  });
}

/**
 * Runs `board <words>` (the words after `board`). `defaults` are the CLI's own settings (server, workspace,
 * token, agent). Returns the exit code.
 */
export async function runBoard(words, defaults, { env = process.env, stdout = process.stdout, stderr = process.stderr, stdin = () => readFileSync(0, "utf8") } = {}) {
  let parsed;
  try {
    parsed = parseBoardArgs(words);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    stderr.write(`error: ${stripControls(e.message, { lines: true })}\n\n${usageOf(e.path || "board")}\n`);
    return 2;
  }
  if (parsed.help) {
    // `board --help`: ours, and where the board's own verbs are listed.
    const subs = parsed.verb === "board" ? Object.keys(VERBS).filter((k) => k.startsWith("board ")) : [];
    stdout.write(`${usageOf(parsed.verb)}\n${subs.length ? `\nthis client's own board verbs (\`hq board help\` lists the board's):\n${subs.map((k) => `  ${synopsis(k)}`).join("\n")}\n` : ""}`);
    return 0;
  }
  const own = parsed.own;
  const o = { ...defaults };
  for (const k of ["server", "workspace", "agent", "root"]) if (own[k] !== undefined) o[k] = own[k];
  let server = String(o.server).replace(/\/+$/, "");
  if (own["token-stdin"]) {
    o.token = String(stdin()).trim();
    if (!o.token) {
      stderr.write("error: --token-stdin: no token on stdin\n");
      return 2;
    }
  } else if (own.server !== undefined && !env.GATEWAY_TOKEN) {
    // Another server on the command line means that server's saved login, not the default one's.
    o.token = savedCredential(o.server, env)?.token || "";
  }
  // The board's address names its gateway (`ops@https://host`, `https://host/b/ops`) or none (the one above).
  let board = "";
  let foreign = false;
  const wanted = own.board || env.GATEWAY_BOARD || o.workspace || "";
  // A plain name is read as it always was (lower-cased, the server judges it); only an address that names
  // a gateway (`name@https://host`, `https://host/b/name`) is parsed, and a bad one is said before anything is sent.
  if (/@|^https?:\/\//i.test(wanted)) {
    try {
      const at = parseBoardAddress(wanted, { server });
      board = at.board;
      if (!at.home) {
        // Another gateway: its own saved login and nobody else's. The token of this command (--token-stdin,
        // GATEWAY_TOKEN, the default server's login) belongs to the gateway it was made for.
        foreign = true;
        server = at.server;
        o.token = tokenFor(server, { env });
      }
    } catch (e) {
      stderr.write(`error: ${e.message}\n`);
      return 2;
    }
  } else board = String(wanted).toLowerCase();
  // An open server takes the name itself as the bearer; a signed-in one, the gateway token, over https only.
  const token = o.token || openName(o.agent);
  const secret = !!o.token;
  const verb = parsed.verb;
  // An agent's tool (GATEWAY_ROLE=agent) speaks on a board as an agent: a person's token is refused
  // before anything is sent or the board CLI is started. Naming the address needs no identity.
  if ((o.role === "agent" || env.GATEWAY_ROLE === "agent") && verb !== "board url") {
    try {
      await createClient({ ...o, server, role: "agent", token: o.token || "", root: o.root || process.cwd() }).requireAgent();
    } catch (e) {
      stderr.write(`error: ${e.message}\n`);
      return 1;
    }
  }
  if (secret && verb !== "board url" && cleartextProblem(server)) {
    stderr.write(`error: ${cleartextProblem(server)}\n`);
    return 1;
  }
  // A review is the workspace's (its gateway's), not a board's: it is opened on --server, from the checkout under --root.
  if (verb.startsWith("board review ")) {
    if (foreign) {
      stderr.write("error: a review is opened on the workspace's own gateway: name it with --server, not --board\n");
      return 2;
    }
    const root = path.resolve(o.root || process.cwd());
    return runReview(verb.slice("board review ".length), own, parsed.positionals, { client: createClient({ ...o, server, root }), root, stdout, stderr });
  }
  const hint = (e) => (foreign && !o.token && (e.status === 401 || e.status === 403) ? `${e.message}: sign in to ${server} first with \`hq login --server ${server}\`` : e.message);
  try {
    if (verb === "board list") {
      if (own.all && own.gateway) {
        stderr.write(`error: --all or --gateway, not both\n\n${usageOf(verb)}\n`);
        return 2;
      }
      if (own.all) return await listAll({ server, o, env, stdout, stderr });
      if (own.gateway) return await listGateway({ server, o, stdout, stderr });
      for (const b of (await ours("GET", `${server}/b`, token, undefined, secret)).boards) stdout.write(`${JSON.stringify(b)}\n`);
      return 0;
    }
    if (verb === "board create") {
      stdout.write(`${JSON.stringify(await ours("POST", `${server}/b`, token, { name: parsed.positionals[0] }, secret))}\n`);
      return 0;
    }
  } catch (e) {
    stderr.write(`error: ${hint(e)}\n`);
    return e.status === 409 ? 3 : 1;
  }
  if (!board) {
    stderr.write("error: which board? pass --board NAME or set GATEWAY_BOARD\n");
    return 2;
  }
  const url = `${server}/b/${board}`;
  if (verb === "board url") {
    stdout.write(`${url}\n`);
    return 0;
  }
  if (verb === "board task create") {
    try {
      return await taskCreate(own, parsed.positionals, { url, token, secret, stdout, stderr });
    } catch (e) {
      stderr.write(`error: ${hint(e)}\n`);
      return e.status ? 1 : 2;
    }
  }
  const cli = findBoardCli(env);
  if (!cli) {
    stderr.write(`error: the board CLI is not installed here. Install it once: pnpm add --global ${BOARD_PACKAGE}@${boardVersion()}\n`);
    return 2;
  }
  const upstream = (args) => runUpstream(cli, args, { ...env, BOARD_URL: url, BOARD_TOKEN: token }, stderr);
  if (verb === "board task complete") {
    let plan;
    try {
      plan = taskComplete(own, parsed.positionals, stderr);
    } catch (e) {
      stderr.write(`error: ${e.message}\n`);
      return 2;
    }
    return plan.args ? upstream(plan.args) : plan.code;
  }
  return upstream(parsed.args.length ? parsed.args : ["help"]);
}
