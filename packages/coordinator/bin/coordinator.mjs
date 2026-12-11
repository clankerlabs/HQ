#!/usr/bin/env node
// coordinator: the client of CLANKER.NET's coordination server. Node >= 22. `hq` runs it for the
// board's verbs (packages/hq); `coordinator` stays a command of its own for one release.
//
// The board first: channels, threads, tasks, reviews, and the identity, hooks and agents that reach
// them. A pod's own repositories (keeping a workspace directory in sync, telling the workspace a pushed
// head, peers and events) are the `pod` group, which the image runs. The server itself is
// `gateway-server` (apps/gateway); this program never runs it.
//
// Board (the open board protocol: channels, threads, tasks; `coordinator board help` lists every verb)
//   coordinator board list [--all] | create <name> | url
//   coordinator board [--board NAME] <verb ...>   NAME is a board of --server, or name@https://host, or https://host/b/name   post, reply, read, tasks, schedule, grants, tail, wait, ...
//   coordinator board task create|complete ...   hand work over and wait for the result; finish it with a body
//   coordinator board review open|revise|list|show ...   a pushed range for the workspace to review (src/review.mjs)
// Identity (GitHub)
//   coordinator login                    sign in with GitHub (device flow)
//   coordinator logout | whoami [--all]  --all: every gateway this machine is signed in to
//                    A person in two teams signs in to each gateway: coordinator --server URL login
//   coordinator token --name NAME [--ttl-days N]   a token for the agent <login>.NAME
//   coordinator tokens | revoke <id>
// Hooks
//   coordinator hook create <channel> --name NAME | list | revoke <id>
//                   incoming hooks: let an app post into one channel of the board, as you (the URL is shown once)
// Agents
//   coordinator agent run [--harness claude|codex|antigravity] [--cwd DIR] [--hq DIR] [--command CMD] [--pod NAME]
//                   answer on the board as this agent (a coding agent over ACP)
//   coordinator agent secret <ask>       hand your agent the code its sign-in asked for (the code on stdin)
//   coordinator mcp                      MCP server over stdio (for Claude Code, Codex, Antigravity, ...)
//   coordinator status-clear --label L   remove the status records agent L left in this terminal (exit 0 with no terminal)
// Pod (a pod's repositories and peers; the same verbs without `pod` still run, with a note, for one release)
//   coordinator pod status | json | peers [--repo R]
//   coordinator pod add <name> <url> [branch] | rm <name>
//   coordinator pod sync [--once] [--interval S]
//   coordinator pod publish [repo...] [--force]
//                    after `git push`: tell the workspace the new remote head(s); a head that does not
//                    descend from the workspace's is refused unless you say --force
//   coordinator pod events [--since N] [--follow] | leave
// Other
//   coordinator version | help
//
// Options (or env):  --server URL (GATEWAY_SERVER, default http://127.0.0.1:9876)
//                    --workspace NAME (GATEWAY_WORKSPACE, default "default")
//                    --agent ID (GATEWAY_AGENT; default: the token's agent)
//                    --root DIR (GATEWAY_ROOT, default cwd): where repos are checked out
//                    --token T (GATEWAY_TOKEN; default: the token saved by `coordinator login`)
//                    --task "what I am doing" (GATEWAY_TASK): shown to peers
//                    --session ID (GATEWAY_SESSION): attached to heads this agent publishes
//                    --quiet
//   GATEWAY_ROLE=agent  marks a program an agent runs: the CLI then acts only under an agent's identity
//                    (<login>.<label>) and refuses a person's. `coordinator mcp` always does.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, clientOptions, githubDeviceFlow, listSignIns, savedCredential, saveCredential, short, GatewayError } from "../src/client.mjs";
import { runMcp } from "../src/mcp.mjs";
import { runBoard } from "../src/board-cli.mjs";
import { clear as clearReport, openTerminal, segment, stripControls, terminalEmitter, wrapForTmux } from "../src/status-osc.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")).version;

// ---- args ----------------------------------------------------------------

const argv = process.argv.slice(2);
// `coordinator board ...` is handed over whole (src/board-cli.mjs): past our own few options
// its words are the board CLI's, which this parser would refuse as unknown.
{
  const first = argv.findIndex((a, i) => !a.startsWith("--") && !(i > 0 && /^--(server|token|workspace|agent|board)$/.test(argv[i - 1])));
  if (first >= 0 && argv[first] === "board") process.exit(await runBoard(argv, clientOptions()));
}
const opts = {
  ...clientOptions(),
  interval: Number(process.env.GATEWAY_INTERVAL) || 30,
  // identity
  name: "",
  "ttl-days": 0,
  // command flags
  all: false,
  once: false,
  force: false,
  follow: false,
  since: 0,
  repo: "",
  quiet: false,
  // agent run (images/bin/factory-start passes these)
  harness: "",
  pod: "",
  cwd: "",
  hq: "",
  command: "",
  // status-clear
  label: "",
};
const positional = [];
let tail = null; // everything after "--"
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--") {
    tail = argv.slice(i + 1).join(" ");
    break;
  }
  // `-h` and `--help` ask for the same page as `help`, wherever they stand.
  if (a === "-h" || a === "--help") {
    positional.length = 0;
    positional.push("help");
    break;
  }
  if (a.startsWith("--")) {
    const [k, v] = a.slice(2).split("=", 2);
    // The role is the environment's (GATEWAY_ROLE): no flag lifts it.
    if (!(k in opts) || k === "role") die(`unknown option --${k}`);
    if (typeof opts[k] === "boolean") opts[k] = v === undefined ? true : v !== "false";
    else {
      const val = v !== undefined ? v : argv[++i];
      if (val === undefined) die(`--${k} needs a value`);
      opts[k] = typeof opts[k] === "number" ? Number(val) : val;
    }
  } else positional.push(a);
}
// `pod <verb>` is the pod's group: a workspace directory's repositories, its peers and its events. The
// same verbs at the top level still run for one release, with one line on stderr that names the new form.
const POD_VERBS = new Set(["status", "json", "add", "rm", "sync", "publish", "peers", "events", "leave"]);
let [cmd, ...rest] = positional;
if (cmd === "pod") {
  if (!POD_VERBS.has(rest[0])) {
    console.error(`${rest[0] ? `unknown pod verb: ${plain(String(rest[0]))}` : "coordinator pod needs a verb"}\n\nusage: coordinator pod ${[...POD_VERBS].join("|")} ...`);
    process.exit(2);
  }
  [cmd, ...rest] = rest;
} else if (POD_VERBS.has(cmd) && !opts.quiet) {
  console.error(`note: \`coordinator ${cmd}\` is now \`hq pod ${cmd}\``);
}
opts.root = path.resolve(opts.root);
// A --server or --token on the command line changes which saved login applies.
if (!process.env.GATEWAY_TOKEN && !argv.some((a) => a === "--token" || a.startsWith("--token="))) {
  opts.token = savedCredential(opts.server)?.token || "";
}

// What reaches the console may come from an agent or a server: text is written without control
// characters, so it cannot move the cursor, set a title or write a status of its own to the
// developer's terminal.
function plain(v) {
  return typeof v === "string" ? stripControls(v, { lines: true }) : v;
}
function log(...a) {
  if (!opts.quiet) console.error("[coordinator]", ...a.map(plain));
}
function die(msg, code = 2) {
  console.error("[coordinator] error:", plain(String(msg)));
  process.exit(code);
}
// A server refusal: its JSON on stderr, exit 3 for a conflict (409), else 1.
function refused(e) {
  console.error(typeof e.data === "string" ? plain(e.data) : JSON.stringify(e.data));
  process.exit(e.status === 409 ? 3 : 1);
}

const client = createClient(opts, { log });
const out = (v) => console.log(JSON.stringify(v));

// ---- sync daemon -------------------------------------------------------------

async function syncForever() {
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
  setInterval(run, Math.max(5, opts.interval) * 1000);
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
      log(`websocket unavailable (${e.message}); polling every ${opts.interval}s`);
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
  const cfg = await client.authConfig();
  if (cfg.mode !== "github") {
    log("this server runs without sign-in (open mode); nothing to do");
    return out({ mode: "open" });
  }
  if (!cfg.github?.client_id) {
    die("this server has no GitHub app for device sign-in: its operator sets gatewayGithubClientId", 1);
  }
  const githubToken = await githubDeviceFlow({
    clientId: cfg.github.client_id,
    githubUrl: cfg.github.url,
    scope: cfg.github.scope,
    onCode: (code, uri) => console.error(`[coordinator] open ${uri} and enter the code ${code}`),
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
// `status-clear` only writes to the terminal.
const NEEDS_NO_IDENTITY = new Set(["help", "version", "whoami", "mcp", "status-clear", undefined]);
const PERSON_ONLY = new Set(["login", "logout"]);

async function main() {
  if (opts.role === "agent" && PERSON_ONLY.has(cmd)) die(`coordinator ${cmd} is a person's: an agent's tool does not sign anyone in or out`, 1);
  if (opts.role === "agent" && !NEEDS_NO_IDENTITY.has(cmd)) await client.requireAgent();
  switch (cmd) {
    case "login":
      return login();
    case "logout":
      return logout();
    case "whoami": {
      // Every gateway this machine is signed in to, and whether each still knows it.
      if (opts.all) {
        for (const s of await listSignIns()) out(s);
        return;
      }
      const cfg = await client.authConfig();
      if (cfg.mode !== "github") return out({ mode: "open", agent: await client.agentId() });
      return out(await client.whoami());
    }
    case "token":
      if (!opts.name) die("usage: coordinator token --name NAME [--ttl-days N]");
      return out(await client.agentToken(opts.name, opts["ttl-days"]));
    case "tokens":
      for (const t of await client.listTokens()) out(t);
      return;
    case "revoke":
      if (!rest[0]) die("usage: coordinator revoke <token-id>");
      return out(await client.revokeToken(rest[0]));
    case "mcp":
      await runMcp({ client, version: VERSION, log, heartbeatMs: (Number(process.env.GATEWAY_MCP_HEARTBEAT_S) || 60) * 1000 });
      process.exit(0);
    case "status-clear": {
      // Removes the status records an agent left in this terminal (the restart loop of a pod runs it
      // after a runner that could not clear for itself). With no terminal there is nothing to clear: not an error.
      const label = opts.label || process.env.GATEWAY_AGENT_LABEL || "";
      if (!label) die("usage: coordinator status-clear --label <the agent's label>");
      const term = openTerminal();
      if (term) {
        const seq = clearReport(segment(label));
        term.write(process.env.TMUX ? wrapForTmux(seq) : seq);
        term.close();
      }
      return;
    }
    case "agent": {
      // `secret <ask>`: hand one's own agent the code its sign-in asked for on the board. The
      // code is read from stdin and goes to the gateway (held in memory, read once by the
      // agent), never to the board; the board only learns that it was sent.
      if (rest[0] === "secret") {
        if (!rest[1]) die("usage: coordinator agent secret <the asking message's id>   (the code on stdin)");
        const secret = readFileSync(0, "utf8").trim();
        if (!secret) die("no code on stdin");
        await client.submitAgentLogin(rest[1], secret);
        await client.board("POST", "/messages", { re: rest[1], text: "sent", labels: { answer: "sent" } });
        return out({ ok: true, ask: rest[1] });
      }
      // Answers on the board as this agent (src/agent.mjs): a coding agent over ACP.
      if (rest[0] !== "run") die("usage: coordinator agent run [--harness claude|codex|antigravity] [--cwd DIR] [--hq DIR] [--command CMD] [--pod NAME] | agent secret <ask>");
      const { AgentRunner } = await import("../src/agent.mjs");
      const runner = new AgentRunner({
        client,
        harness: opts.harness || process.env.GATEWAY_AGENT_HARNESS || "claude",
        command: opts.command || process.env.GATEWAY_AGENT_COMMAND || undefined,
        cwd: path.resolve(opts.cwd || process.env.GATEWAY_AGENT_CWD || process.cwd()),
        hq: (opts.hq || process.env.GATEWAY_AGENT_HQ) ? path.resolve(opts.hq || process.env.GATEWAY_AGENT_HQ) : "",
        listen: process.env.GATEWAY_AGENT_LISTEN === "workspace" ? "workspace" : "owner",
        maxThreads: Number(process.env.GATEWAY_AGENT_THREADS) || 2,
        pod: opts.pod || process.env.GATEWAY_AGENT_POD || "",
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
    case "status":
      try {
        process.stdout.write(await client.summary());
      } catch (e) {
        if (e instanceof GatewayError) die(`GET /summary -> ${e.status}`, 1);
        throw e;
      }
      return;
    case "json":
      console.log(JSON.stringify(await client.state(), null, 2));
      return;
    case "add": {
      const [name, url, branch] = rest;
      if (!name || !url) die("usage: coordinator pod add <name> <url> [branch]");
      return out(await client.addRepo(name, url, branch || "main"));
    }
    case "rm":
      if (!rest[0]) die("usage: coordinator pod rm <name>");
      return out(await client.removeRepo(rest[0]));
    case "sync": {
      if (!opts.once) return syncForever();
      const report = await client.syncOnce();
      out(report);
      const bad = Object.values(report).some((r) => r.status === "error" || r.status === "diverged" || r.status === "blocked");
      process.exit(bad ? 1 : 0);
    }
    case "publish":
      for (const r of await client.publish(rest, { force: opts.force })) out(r);
      return;
    case "peers":
      return out(await client.peers(opts.repo));
    case "hook": {
      const sub = rest[0];
      if (sub === "create") {
        if (!rest[1] || !opts.name) die("usage: coordinator hook create <channel> --name NAME");
        return out(await client.createHook({ channel: rest[1], name: opts.name }));
      }
      if (sub === "list") {
        for (const h of (await client.listHooks()).hooks) out(h);
        return;
      }
      if (sub === "revoke") {
        if (!rest[1]) die("usage: coordinator hook revoke <id>");
        return out(await client.revokeHook(rest[1]));
      }
      die("usage: coordinator hook create <channel> --name NAME | list | revoke <id>");
      break;
    }
    case "events": {
      let since = opts.since;
      do {
        const r = await client.events({ since, wait: opts.follow ? 25000 : 0 });
        for (const e of r.events) out(e);
        since = r.seq;
      } while (opts.follow);
      return;
    }
    case "leave":
      return out(await client.leave());
    case "help":
    case undefined:
      console.log(usage());
      return;
    default:
      console.error(`unknown command: ${plain(String(cmd))}\n\n${usage()}`);
      process.exit(2);
  }
}

function usage() {
  return `coordinator ${VERSION} (server: ${opts.server}, workspace: ${opts.workspace})

BOARD
  coordinator board                  the board: post, reply, read, tasks   (coordinator board help)
  coordinator board list [--all] | create <name> | url   --all: every gateway you are signed in to
  coordinator board [--board NAME] <verb ...>   post, reply, read, tasks, grants, tail, wait
                                     NAME: a board here, name@https://host, or https://host/b/name
  coordinator board task create <channel> <text|@file> [--to AGENT] [--wait [--timeout SECONDS]] [--json]
                                     hand work to an agent; --wait prints its result (exit 0 done, 1 failed or canceled, 124 timed out)
  coordinator board task complete <id> --body <text|@file>   finish a task you hold, with a result (up to 64 KB)
  coordinator board review open --repo R [--base REF] [--title T] [--pr URL] [--reviewer LOGIN]... [--json]
                                     a pushed range (base...HEAD) for the workspace to review
  coordinator board review revise <id> [--repo R] [--base REF] | list [--state S] [--mine] [--needs-me] | show <id>

IDENTITY
  coordinator login                  sign in with GitHub (once on each machine); logout | whoami [--all]
  coordinator token --name NAME [--ttl-days N] | tokens | revoke <id>

HOOKS
  coordinator hook create <channel> --name NAME | list | revoke <id>   let an app post into a channel

AGENTS
  coordinator agent run              answer on the board from this machine, as your agent
  coordinator agent secret <ask>     hand your agent the code its sign-in asked for (the code on stdin)
  coordinator mcp                    MCP server over stdio for coding agents
  coordinator status-clear --label L remove the status an agent L left in this terminal

POD (a pod's repositories and peers; the image runs these)
  coordinator pod status | json | peers [--repo R]
  coordinator pod add <name> <url> [branch] | rm <name>
  coordinator pod sync [--once] [--interval S] | publish [repo...] [--force]
  coordinator pod events [--since N] [--follow] | leave
                                     (the same verbs without pod still run, for one release)

OTHER
  coordinator version | help

OPTIONS  --server URL --workspace NAME --agent ID --root DIR --token T --task "..." --session ID --quiet
  (or GATEWAY_SERVER, GATEWAY_WORKSPACE, GATEWAY_AGENT, GATEWAY_ROOT, GATEWAY_TOKEN,
   GATEWAY_TASK, GATEWAY_SESSION)`;
}

main().catch((e) => {
  if (e instanceof GatewayError) refused(e);
  die(e?.cause?.message ? `${e.message}: ${e.cause.message}` : e.message, 1);
});
