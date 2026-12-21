#!/usr/bin/env node
// coordinator: the client of CLANKER.NET's coordination server. Node >= 22. `hq` runs it for every
// verb of its table (src/verbs.mjs: the verbs, their options and the usage text, which `hq help`
// shows too); the image also runs it by this name.
//
// The board first: channels, threads, tasks, reviews, and the identity, hooks and agents that reach
// them. A pod's own repositories (keeping a workspace directory in sync, telling the workspace a pushed
// head, peers and events) are the `pod` group, which the image runs. The server itself is
// `gateway-server` (apps/gateway); this program never runs it.
//
// Each verb reads its own options, after the verb, strict: an option it does not take, or a verb this
// table does not have, exits 2 with the verb's usage. `board` reads its own options, then hands the
// upstream board CLI the rest (src/board-cli.mjs). Data goes to stdout; messages to stderr, `hq: ...`
// for progress and `error: ...` for a failure. Exit 0 ok, 1 failure, 2 usage, 3 a conflict (409).
//
// GATEWAY_ROLE=agent marks a program an agent runs: the CLI then acts only under an agent's identity
// (<login>.<name>) and refuses a person's. `mcp` always does.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, clientOptions, githubBase, githubDeviceFlow, listSignIns, savedCredential, saveCredential, scopeProblem, short, GatewayError } from "../src/client.mjs";
import { cleartextProblem, originOf } from "../src/gateways.mjs";
import { runMcp } from "../src/mcp.mjs";
import { hqSkills } from "../src/skills.mjs";
import { runBoard } from "../src/board-cli.mjs";
import * as worktrees from "../src/worktree.mjs";
import { clear as clearReport, openTerminal, segment, stripControls, terminalEmitter, wrapForTmux } from "../src/status-osc.mjs";
import { UsageError, findVerb, helpText, parseVerb, usageOf, verbsOf } from "../src/verbs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")).version;

// What reaches the console may come from an agent or a server: text is written without control
// characters, so it cannot move the cursor, set a title or write a status of its own to the
// developer's terminal.
function plain(v) {
  return typeof v === "string" ? stripControls(v, { lines: true }) : v;
}
let quiet = false;
function log(...a) {
  if (!quiet) console.error("hq:", ...a.map(plain));
}
function die(msg, code = 1) {
  console.error(`error: ${plain(String(msg))}`);
  process.exit(code);
}
/** A command line this client does not run: the reason and the usage of what was meant, exit 2. */
function usageExit(message, verbPath = "") {
  console.error(`error: ${plain(String(message))}\n\n${verbPath ? usageOf(verbPath) : page()}`);
  process.exit(2);
}
// A server refusal: its JSON on stderr, exit 3 for a conflict (409), else 1.
function refused(e) {
  console.error(typeof e.data === "string" ? plain(e.data) : JSON.stringify(e.data));
  process.exit(e.status === 409 ? 3 : 1);
}
const out = (v) => console.log(JSON.stringify(v));
const page = () => {
  const o = clientOptions();
  return helpText(`coordinator ${VERSION} (server: ${o.server}, workspace: ${o.workspace})`);
};

// ---- the command line ------------------------------------------------------------

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  console.log(`coordinator ${VERSION}`);
  process.exit(0);
}
if (!argv.length || argv[0] === "--help" || argv[0] === "-h") {
  console.log(page());
  process.exit(0);
}
// `board`: its own options, then the upstream board CLI's words (src/board-cli.mjs).
if (argv[0] === "board") process.exit(await runBoard(argv.slice(1), clientOptions()));

const found = findVerb(argv);
if (!found.path) {
  usageExit(argv[0].startsWith("-") ? `\`${argv[0]}\` before a verb: options go after the verb` : `unknown verb: ${argv[0]}`);
}
if (!found.entry && (found.rest[0] === "--help" || found.rest[0] === "-h")) {
  console.log(usageOf(found.path));
  process.exit(0);
}
if (!found.entry) {
  const asked = found.rest[0];
  usageExit(asked && !asked.startsWith("-") ? `unknown verb: ${found.path} ${asked} (hq ${found.path} ${verbsOf(found.path).join("|")})` : `hq ${found.path} needs a verb: ${verbsOf(found.path).join("|")}`, found.path);
}
const cmd = found.path;
let parsed;
try {
  parsed = parseVerb(cmd, found.rest);
} catch (e) {
  if (e instanceof UsageError) usageExit(e.message, cmd);
  throw e;
}
if (parsed.help) {
  console.log(usageOf(cmd));
  process.exit(0);
}
const flags = parsed.values;
const args = parsed.positionals;
quiet = !!flags.quiet;

const opts = clientOptions();
for (const k of ["server", "workspace", "agent", "root", "task", "session"]) if (flags[k] !== undefined) opts[k] = flags[k];
opts.root = path.resolve(opts.root);
if (flags["token-stdin"]) {
  opts.token = readFileSync(0, "utf8").trim();
  if (!opts.token) usageExit("--token-stdin: no token on stdin", cmd);
} else if (flags.server !== undefined && !process.env.GATEWAY_TOKEN) {
  // A --server on the command line means that server's saved login.
  opts.token = savedCredential(opts.server)?.token || "";
}
const client = createClient(opts, { log });

// ---- sync daemon -------------------------------------------------------------

async function syncForever(intervalS) {
  let pending = false;
  let running = false;
  const run = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      await client.syncOnce();
    } catch (e) {
      log(`sync failed: ${e.message}`);
    } finally {
      running = false;
      if (pending) {
        pending = false;
        setTimeout(run, 200);
      }
    }
  };
  await run();
  setInterval(run, Math.max(5, intervalS) * 1000);
  const agent = await client.agentId();
  // React immediately to new heads and repo changes over WebSocket.
  let backoff = 1000;
  const connect = async () => {
    let ws;
    let url;
    try {
      // A fresh address for every connection: a signed-in client's carries a single-use ticket.
      url = await client.wsUrl();
    } catch (e) {
      log(`websocket ticket refused (${e.message}); retrying in ${backoff / 1000}s`);
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30000);
      return;
    }
    try {
      ws = new WebSocket(url);
    } catch (e) {
      log(`websocket unavailable (${e.message}); polling every ${intervalS}s`);
      return;
    }
    ws.onopen = () => {
      backoff = 1000;
      log("websocket connected");
      ws.send(JSON.stringify({ type: "hello", agent }));
    };
    ws.onmessage = (m) => {
      let msg;
      try {
        msg = JSON.parse(m.data);
      } catch {
        return;
      }
      if (msg.kind !== "event") return;
      const { type: t, data } = msg.event;
      if (t === "head" && data.agent === agent) return;
      if (t === "head" || t === "repo.added" || t === "repo.updated" || t === "repo.removed") {
        log(`event ${t} ${data.repo ?? data.name ?? ""} ${data.sha ? short(data.sha) : ""}`.trim());
        run();
      }
    };
    ws.onclose = () => {
      log(`websocket closed; reconnecting in ${backoff / 1000}s`);
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30000);
    };
    ws.onerror = () => {};
  };
  await connect();
}

// ---- identity ------------------------------------------------------------------

async function login() {
  // The GitHub token is posted to the gateway: never over plain http to another machine.
  const insecure = cleartextProblem(opts.server);
  if (insecure) die(insecure);
  let github;
  try {
    github = githubBase(flags["github-host"]);
  } catch (e) {
    usageExit(e.message, "login");
  }
  const cfg = await client.authConfig();
  if (cfg.mode !== "github") {
    log("this server runs without sign-in (open mode); nothing to do");
    return out({ mode: "open" });
  }
  if (!cfg.github?.client_id) die("this server has no GitHub app for device sign-in: its operator sets gatewayGithubClientId");
  // The gateway says which GitHub it signs in through; this client talks to github.com unless the person names another.
  const expected = originOf(cfg.github.url) ?? "https://github.com";
  if (!flags["github-host"] && expected !== github) die(`this gateway signs in through ${expected}, not github.com: if you trust it, say so with \`hq login --github-host ${new URL(expected).host}\``);
  const wide = scopeProblem(cfg.github.scope);
  if (wide) die(wide);
  log(cfg.github.scope ? `the gateway asks ${github} for the scope ${cfg.github.scope}` : `the gateway asks ${github} for no scope (your public identity only)`);
  const githubToken = await githubDeviceFlow({
    clientId: cfg.github.client_id,
    githubUrl: github,
    scope: cfg.github.scope,
    onCode: (code, uri) => console.error(`hq: open ${plain(String(uri))} and enter the code ${plain(String(code))}`),
  });
  const t = await client.exchangeGithubToken(githubToken);
  saveCredential(opts.server, { token: t.token, token_id: t.id, login: t.login, agent: t.agent, expires_at: t.expires_at });
  log(`signed in to ${opts.server} as ${t.login}`);
  out({ login: t.login, agent: t.agent, expires_at: t.expires_at });
}

async function logout() {
  const cred = savedCredential(opts.server);
  if (!cred) return out({ ok: true, signed_in: false });
  try {
    await createClient({ ...opts, token: cred.token }).revokeToken(cred.token_id);
  } catch (e) {
    log(`could not revoke the token on the server (${e.message}); removing it here anyway`);
  }
  saveCredential(opts.server, null);
  out({ ok: true, signed_in: false });
}

// ---- commands --------------------------------------------------------------

// What an agent's tool (GATEWAY_ROLE=agent) may do without an identity of its own: read the usage
// and say who it is. Everything else is refused under a person's token (the client checks it
// before its first call), and signing a person in or out is a person's, never an agent tool's.
// `mcp` asks for itself: it answers the protocol whoever it is run as, and each tool call refuses a
// person's identity with the reason, so an agent is told why instead of finding no server.
// `agent clear` only writes to the terminal.
const NEEDS_NO_IDENTITY = new Set(["help", "version", "whoami", "mcp", "agent clear", "worktree add", "worktree list", "worktree remove", "worktree prune"]);
const PERSON_ONLY = new Set(["login", "logout"]);

/** A count given on the command line: a whole number, at least `min`. */
function count(name, fallback, min = 0) {
  if (flags[name] === undefined) return fallback;
  const n = Number(flags[name]);
  if (!Number.isInteger(n) || n < min) usageExit(`--${name} is a whole number${min ? ` of at least ${min}` : ""}`, cmd);
  return n;
}

// ---- worktrees ---------------------------------------------------------------

/** What a Claude Code worktree hook is given on stdin (JSON), or {}. */
function hookInput() {
  try {
    const t = readFileSync(0, "utf8").trim();
    return t ? JSON.parse(t) : {};
  } catch {
    return die("--claude: stdin is not the hook's JSON", 1);
  }
}

function worktreeVerb() {
  const cwd = process.cwd();
  const show = (rows) => {
    for (const r of rows) out(r);
  };
  try {
    if (cmd === "worktree add") {
      let label = args[0];
      let at = cwd;
      if (flags.claude) {
        const hook = hookInput();
        label = worktrees.labelFrom(hook.name ?? label ?? "");
        at = hook.cwd || cwd;
      }
      if (!label) usageExit("a label is needed: hq worktree add <label>", cmd);
      const made = worktrees.add({ cwd: at, label, repos: flags.repo ?? [], all: !!flags.all, from: flags.from, detach: !!flags.detach });
      // A Claude Code hook reads the folder to work in from the last line of stdout.
      if (flags.claude) return console.log(made[0].path);
      if (!flags.json) for (const m of made) log(`${m.created ? "made" : "found"} ${m.path}${m.branch ? ` on ${m.branch}` : ""}`);
      return show(made);
    }
    if (cmd === "worktree list") {
      const rows = worktrees.list({ cwd }).map(worktrees.publicView);
      if (flags.json) return console.log(JSON.stringify(rows, null, 2));
      return show(rows);
    }
    if (cmd === "worktree remove") {
      let target = args[0];
      if (flags.claude) target = hookInput().worktree_path ?? target;
      if (!target) usageExit("a label or a path is needed: hq worktree remove <label|path>", cmd);
      const done = worktrees.remove({ cwd, target });
      show(done);
      if (done.some((d) => !d.removed)) process.exit(1);
      return;
    }
    const hours = flags.hours === undefined ? 24 : Number(flags.hours);
    if (!Number.isFinite(hours) || hours < 0) usageExit("--hours is a number of hours", cmd);
    return show(worktrees.prune({ cwd, write: !!flags.write, hours }));
  } catch (e) {
    if (e instanceof worktrees.WorktreeError) die(e.message);
    throw e;
  }
}

async function main() {
  if (opts.role === "agent" && cmd === "token revoke" && flags.all) die("hq token revoke --all is a person's: an agent's tool does not end its siblings' tokens");
  // A pod's programs are an agent's, whoever types them: a person's token saved there would be readable by
  // every process of the pod. The pod is told by its broker's socket.
  if (PERSON_ONLY.has(cmd) && existsSync(process.env.FACTORY_BROKER_SOCKET || "/run/factory/broker.sock")) die(`hq ${cmd} is run on your own machine, not in a pod: a token saved in a pod is readable by every process there`);
  if (opts.role === "agent" && PERSON_ONLY.has(cmd)) die(`hq ${cmd} is a person's: an agent's tool does not sign anyone in or out`);
  if (opts.role === "agent" && !NEEDS_NO_IDENTITY.has(cmd)) await client.requireAgent();
  switch (cmd) {
    case "login":
      return login();
    case "logout":
      return logout();
    case "whoami": {
      // Every gateway this machine is signed in to, and whether each still knows it.
      if (flags.all) {
        for (const s of await listSignIns()) out(s);
        return;
      }
      const cfg = await client.authConfig();
      if (cfg.mode !== "github") return out({ mode: "open", agent: await client.agentId() });
      return out(await client.whoami());
    }
    case "token create":
      return out(await client.agentToken(flags.name, count("ttl-days", 0, 1)));
    case "token list":
      for (const t of await client.listTokens()) out(t);
      return;
    case "token revoke":
      return out(flags.all ? await client.revokeAgentTokens() : await client.revokeToken(args[0]));
    case "mcp": {
      // --skills: the HQ's skills (`.hq/.agents/skills`), the HQ found the way the engine finds it.
      let skills = null;
      if (flags.skills) {
        const found = hqSkills(process.cwd(), process.env);
        if (found.problem) die(`--skills: ${found.problem}`);
        skills = found.dir;
      }
      // --channel (experimental): push what is addressed to this agent into the running session as a
      // Claude Code channel. The session that wants it sets GATEWAY_MCP_CHANNEL=1 in its own environment,
      // which the harness hands to the servers it starts (images/bin/factory-start): the flag in the
      // shared server entry would turn it on for every session, headless ones too. Whose messages count
      // is the agent's `listen`, the same variable `agent run` reads.
      const channel = flags.channel || process.env.GATEWAY_MCP_CHANNEL === "1" ? { listen: process.env.GATEWAY_AGENT_LISTEN === "workspace" ? "workspace" : "owner" } : null;
      await runMcp({ client, version: VERSION, log, skills, channel });
      process.exit(0);
    }
    case "agent clear": {
      // Removes the status records an agent left in this terminal (the restart loop of a pod runs it
      // after a runner that could not clear for itself). With no terminal there is nothing to clear: not an error.
      const term = openTerminal();
      if (term) {
        const seq = clearReport(segment(flags.name));
        term.write(process.env.TMUX ? wrapForTmux(seq) : seq);
        term.close();
      }
      return;
    }
    case "agent secret": {
      // Hand one's own agent the code its sign-in asked for on the board. The code is read from
      // stdin and goes to the gateway (held in memory, read once by the agent), never to the board;
      // the board only learns that it was sent.
      const secret = readFileSync(0, "utf8").trim();
      if (!secret) usageExit("no code on stdin", cmd);
      await client.submitAgentLogin(args[0], secret);
      await client.board("POST", "/messages", { re: args[0], text: "sent", labels: { answer: "sent" } });
      return out({ ok: true, ask: args[0] });
    }
    case "agent run": {
      // Answers on the board as this agent (src/agent.mjs): a coding agent over ACP.
      const { AgentRunner } = await import("../src/agent.mjs");
      const runner = new AgentRunner({
        client,
        harness: flags.harness || "claude",
        command: flags.command || undefined,
        cwd: path.resolve(flags.cwd || process.cwd()),
        hq: flags.hq ? path.resolve(flags.hq) : "",
        listen: process.env.GATEWAY_AGENT_LISTEN === "workspace" ? "workspace" : "owner",
        maxThreads: Number(process.env.GATEWAY_AGENT_THREADS) || 2,
        pod: flags.pod || "",
        version: VERSION,
        // What the agent is doing, told to the terminal it runs in (src/status-osc.mjs); none without a terminal.
        status: ({ label, app }) => terminalEmitter({ label, app }),
        log,
      });
      // SIGUSR2 writes the status records again (a reader that attached after they were written).
      // It is taken before anything else starts: its default action ends the process.
      process.on("SIGUSR2", () => runner.resendStatus());
      for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => runner.stop().then(() => process.exit(0)));
      // Whatever way the process ends, its records leave the terminal with it (a second clear is not written).
      process.on("exit", () => runner.status?.clear());
      await runner.start();
      await runner.loop();
      return;
    }
    case "version":
      console.log(`coordinator ${VERSION}`);
      return;
    case "help":
      if (!args.length) return console.log(page());
      {
        const asked = findVerb(args);
        if (!asked.path || asked.rest.length) usageExit(`unknown verb: ${args.join(" ")}`);
        console.log(usageOf(asked.path));
      }
      return;
    case "pod status":
      if (flags.json) return console.log(JSON.stringify(await client.state(), null, 2));
      try {
        process.stdout.write(await client.summary());
      } catch (e) {
        if (e instanceof GatewayError) die(`GET /summary -> ${e.status}`);
        throw e;
      }
      return;
    case "pod add":
      return out(await client.addRepo(args[0], args[1], args[2] || "main"));
    case "pod remove":
      return out(await client.removeRepo(args[0]));
    case "pod sync": {
      const interval = count("interval", 30, 5);
      if (!flags.once) return syncForever(interval);
      const report = await client.syncOnce();
      out(report);
      const bad = Object.values(report).some((r) => r.status === "error" || r.status === "diverged" || r.status === "blocked");
      process.exit(bad ? 1 : 0);
    }
    case "pod publish":
      for (const r of await client.publish(args, { force: !!flags.force })) out(r);
      return;
    case "pod peers":
      return out(await client.peers(flags.repo || ""));
    case "pod events": {
      let since = count("since", 0);
      do {
        const r = await client.events({ since, wait: flags.follow ? 25000 : 0 });
        for (const e of r.events) out(e);
        since = r.seq;
      } while (flags.follow);
      return;
    }
    case "pod leave":
      return out(await client.leave());
    case "hook create":
      return out(await client.createHook({ channel: args[0], name: flags.name }));
    case "hook list":
      for (const h of (await client.listHooks()).hooks) out(h);
      return;
    case "hook revoke":
      return out(await client.revokeHook(args[0]));
    case "worktree add":
    case "worktree list":
    case "worktree remove":
    case "worktree prune":
      return worktreeVerb();
    default:
      // A row of the table this program has no case for: the table and the program disagree.
      die(`hq ${cmd} is in the verb table and not in this program`);
  }
}

main().catch((e) => {
  if (e instanceof GatewayError) refused(e);
  die(e?.cause?.message ? `${e.message}: ${e.cause.message}` : e.message);
});
