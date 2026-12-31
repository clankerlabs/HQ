// End-to-end through the CLI (`coordinator`) against `gateway-server serve` on workerd, two agents with
// real git repos and a bare remote, live sync over WebSocket, claims,
// messaging, the hook output, and the event log.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { git, tempDir, waitFor } from "@clankerlabs/common/testing";
import {
  testServer,
  client,
  makeRemote,
  commitAndPush,
  cliRunner,
  cliDaemon,
  CLI,
  SERVER_CLI,
} from "./helpers.ts";

let srv: Awaited<ReturnType<typeof testServer>>;
let api: ReturnType<typeof client>;
let run: ReturnType<typeof cliRunner>;
let dir: string;
let origin: string;
let c0: string;
let A: string;
let B: string;
const WS = "cli-" + Date.now().toString(36);

before(async () => {
  srv = await testServer({ viaCli: true });
  api = client(srv.url, WS);
  run = cliRunner({ url: srv.url, ws: WS });
  dir = tempDir("cb-cli-");
  ({ origin, c0 } = makeRemote(dir));
  A = path.join(dir, "A");
  B = path.join(dir, "B");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

/** The server's own program (src/server/cli.ts), run to the end. */
function serverRun(args: string[], env = {}) {
  const r = spawnSync(process.execPath, [SERVER_CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("serve started through gateway-server logged its address", () => {
  assert.match(
    srv.log,
    /gateway server on http:\/\/127\.0\.0\.1:\d+ \(workerd/,
  );
});

test("version, help, the server's commands gone, and argument errors", () => {
  assert.match(run("x", dir, ["version"]).stdout, /^coordinator \d+\.\d+\.\d+/);
  let r: ReturnType<typeof serverRun> = run("x", dir, []);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /hq pod sync \[--once\]/);
  // The page leads with the board, then identity, hooks, agents and the pod's own verbs; -h / --help are the same page as `help`.
  for (const flag of [["-h"], ["--help"], ["help"]]) {
    r = run("x", dir, flag);
    assert.equal(r.code, 0, flag.join(" "));
    assert.match(r.stdout, /\n\nBOARD\n {2}hq board/);
    const at = ["BOARD", "IDENTITY", "HOOKS", "AGENTS", "POD", "OTHER"].map(
      (h) => r.stdout.indexOf(`\n${h}`),
    );
    assert.ok(
      at.every((i, n) => i > 0 && (n === 0 || i > at[n - 1]!)),
      "board first, the pod's verbs last",
    );
    assert.doesNotMatch(
      r.stdout,
      /RUN A SERVER|hq serve/,
      "the client runs no server: that is gateway-server",
    );
  }
  r = run("x", dir, ["bogus"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown verb: bogus/);
  r = run("x", dir, ["--nope"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /`--nope` before a verb: options go after the verb/);
  r = run("x", dir, ["pod", "add", "onlyname"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /usage: hq pod add/);
  r = run("x", dir, ["pod", "bogus"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown verb: pod bogus/);
  for (const verb of ["serve", "config"]) {
    r = run("x", dir, [verb]);
    assert.equal(r.code, 2, `hq ${verb} does not exist`);
    assert.match(r.stderr, new RegExp(`unknown verb: ${verb}`));
  }
  r = serverRun(
    [
      "config",
      "--port",
      "4242",
      "--data",
      path.join(dir, "d"),
      "--github-org",
      "clankerlabs",
    ],
    { GATEWAY_ALARM_MS: "500" },
  );
  assert.equal(r.code, 0);
  assert.match(r.stdout, /address = "127\.0\.0\.1:4242"/);
  assert.match(r.stdout, /enableSql = true/);
  assert.match(r.stdout, /\(name = "GATEWAY_AUTH", text = "github"\)/);
  assert.match(
    r.stdout,
    /\(name = "GATEWAY_GITHUB_ORG", text = "clankerlabs"\)/,
  );
  assert.match(r.stdout, /allow = \["public"\]/);
  assert.match(r.stdout, /\(name = "GATEWAY_ALARM_MS", text = "500"\)/);
  assert.ok(
    r.stdout.includes(
      `disk = (path = ${JSON.stringify(path.join(dir, "d", "objects"))}`,
    ),
  );
  assert.match(
    serverRun(["config"]).stdout,
    /\(name = "GATEWAY_AUTH", text = "open"\)/,
  );
  assert.match(serverRun(["version"]).stdout, /^gateway-server \d+\.\d+\.\d+/);
  r = serverRun([
    "serve",
    "--host",
    "0.0.0.0",
    "--port",
    "4243",
    "--data",
    path.join(dir, "d2"),
  ]);
  assert.equal(r.code, 2, "an open server on a public interface is refused");
  assert.match(r.stderr, /refusing to serve 0\.0\.0\.0 without sign-in/);
  r = run("x", dir, ["pod", "status"], {
    env: { GATEWAY_SERVER: "http://127.0.0.1:1" },
  });
  assert.equal(r.code, 1, "unreachable server is an error");
});

test("add, status, json on an empty workspace", () => {
  const r = run("alice", A, ["pod", "add", "demo", origin, "main"]);
  assert.equal(r.code, 0);
  assert.equal(r.json.name, "demo");
  assert.equal(r.json.head, null);
  assert.match(
    run("alice", A, ["pod", "status"]).stdout,
    /- demo {2}.*origin\.git {2}branch=main {2}head=-/,
  );
  assert.equal(
    JSON.parse(run("alice", A, ["pod", "status", "--json"]).stdout).repos
      .length,
    1,
  );
});

test("first sync clones, publishes the head, and heartbeats", async () => {
  let r = run("alice", A, ["pod", "sync", "--once", "--task", "first clone"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.demo.status, "synced");
  assert.equal(r.json.demo.head, c0);
  assert.ok(existsSync(path.join(A, "demo", ".git")));
  const st = (await api("GET", "/")).data;
  assert.equal(st.repos[0].head, c0);
  assert.equal(st.repos[0].head_by, "alice");
  assert.equal(st.agents[0].id, "alice");
  assert.equal(st.agents[0].info.task, "first clone");
  r = run("bob", B, ["pod", "sync", "--once"]);
  assert.equal(r.json.demo.status, "synced");
  assert.equal(git(path.join(B, "demo"), "rev-parse", "HEAD"), c0);
});

test("ahead, publish with --session provenance, and a one-shot fast-forward", async () => {
  writeFileSync(path.join(A, "demo", "a.txt"), "from alice\n");
  git(path.join(A, "demo"), "add", ".");
  git(path.join(A, "demo"), "commit", "-q", "-m", "alice adds a.txt");
  const c1 = git(path.join(A, "demo"), "rev-parse", "HEAD");
  let r = run("alice", A, ["pod", "sync", "--once"]);
  assert.equal(r.json.demo.status, "ahead");
  assert.match(r.json.demo.detail, /1 unpushed commit/);
  git(path.join(A, "demo"), "push", "-q", "origin", "main");
  r = run("alice", A, ["pod", "publish", "demo", "--session", "sess-123"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.head, c1);
  assert.equal(r.json.changed, true);
  assert.deepEqual(r.json.provenance, { session: "sess-123", agent: "alice" });
  assert.equal(run("alice", A, ["pod", "publish", "demo"]).json.changed, false);
  assert.equal(run("alice", A, ["pod", "publish", "nope"]).code, 1);
  r = run("bob", B, ["pod", "sync", "--once"]);
  assert.equal(r.json.demo.status, "synced");
  assert.equal(git(path.join(B, "demo"), "rev-parse", "HEAD"), c1);
  assert.match(
    run("bob", B, ["pod", "status"]).stdout,
    /head=\w{10} {2}\(by alice, \d+s ago\) {2}session=sess-123/,
  );
});

let bobDaemon: ReturnType<typeof cliDaemon>;
test("live sync: the daemon fast-forwards on a head event within seconds", async () => {
  bobDaemon = cliDaemon({ url: srv.url, ws: WS }, "bob", B, [
    "pod",
    "sync",
    "--interval",
    "60",
  ]);
  await waitFor(() => bobDaemon.log.includes("websocket connected"), {
    what: "bob's websocket",
  });
  const c2 = commitAndPush(
    path.join(A, "demo"),
    "b.txt",
    "second\n",
    "alice adds b.txt",
  );
  run("alice", A, ["pod", "publish"]);
  await waitFor(() => git(path.join(B, "demo"), "rev-parse", "HEAD") === c2, {
    what: "bob to fast-forward",
  });
  // The checkout moves first; the daemon says so, and reports it, a moment later.
  await waitFor(() => /fast-forwarded/.test(bobDaemon.log), {
    what: "bob's log to say so",
  });
  const bobNow = async () =>
    (await api("GET", "/")).data.agents.find(
      (a: { id: string }) => a.id === "bob",
    );
  await waitFor(async () => (await bobNow()).repos.demo.head === c2, {
    what: "bob to report the new head",
  });
  const bob = await bobNow();
  assert.equal(bob.online, true);
  assert.equal(bob.repos.demo.head, c2);
});

test("dirty, blocked, diverged, off-branch and error checkouts are reported, never touched", async () => {
  const bdemo = path.join(B, "demo");
  writeFileSync(path.join(bdemo, "README.md"), "# demo (edited by bob)\n");
  let r = run("bob", B, ["pod", "sync", "--once"]);
  assert.equal(r.json.demo.dirty, true);
  assert.equal(r.json.demo.status, "synced");
  // A remote change to the same file: fast-forward would clobber bob's edit -> blocked.
  commitAndPush(
    path.join(A, "demo"),
    "README.md",
    "# demo (alice)\n",
    "alice edits readme",
  );
  run("alice", A, ["pod", "publish"]);
  r = run("bob", B, ["pod", "sync", "--once"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.demo.status, "blocked");
  assert.match(r.json.demo.detail, /fast-forward refused/);
  assert.ok(
    git(bdemo, "status", "--porcelain").length > 0,
    "bob's edit survives",
  );
  // Commit it locally: now bob and the remote both moved -> diverged.
  git(bdemo, "commit", "-q", "-am", "bob edits readme");
  const bobHead = git(bdemo, "rev-parse", "HEAD");
  r = run("bob", B, ["pod", "sync", "--once"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.demo.status, "diverged");
  assert.equal(git(bdemo, "rev-parse", "HEAD"), bobHead);
  // Off the tracked branch: left alone.
  git(bdemo, "checkout", "-q", "-b", "experiment");
  r = run("bob", B, ["pod", "sync", "--once"]);
  assert.equal(r.json.demo.status, "off-branch");
  assert.match(r.json.demo.detail, /checked out experiment/);
  // Back on main and reset to origin: synced again.
  git(bdemo, "checkout", "-q", "main");
  git(bdemo, "reset", "-q", "--hard", "origin/main");
  r = run("bob", B, ["pod", "sync", "--once"]);
  assert.equal(r.json.demo.status, "synced");
  // A non-git directory in the way is an error.
  const C = path.join(dir, "C");
  mkdirSync(path.join(C, "demo"), { recursive: true });
  writeFileSync(path.join(C, "demo", "junk"), "");
  r = run("carol", C, ["pod", "sync", "--once"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.demo.status, "error");
  assert.match(r.json.demo.detail, /not a git repo/);
});

test("peers through the CLI; the verbs the board replaced are refused by name", () => {
  let r = run("alice", A, ["pod", "peers"]);
  assert.ok(r.json.peers.some((p: { agent: string }) => p.agent === "bob"));
  assert.ok(!r.json.peers.some((p: { agent: string }) => p.agent === "alice"));
  assert.equal(
    run("alice", A, ["pod", "peers", "--repo", "nothing"]).json.count,
    0,
  );
  // Talking and claiming work are `hq board ...` now: the old verbs are not commands.
  for (const gone of [
    ["claim", "demo", "src"],
    ["release", "demo", "src"],
    ["send", "bob", "--", "hi"],
    ["inbox"],
    ["messages"],
    ["read", "m1"],
  ]) {
    r = run("alice", A, gone);
    assert.notEqual(r.code, 0, gone[0]);
    assert.match(r.stderr, /usage|unknown/i, gone[0]);
  }
  const help = run("alice", A, ["help"]);
  assert.match(help.stdout + help.stderr, /hq board/);
  assert.doesNotMatch(
    help.stdout + help.stderr,
    /gateway (claim|send|inbox|messages)\b/,
  );
});

test("events, rm, leave", async () => {
  let r = run("alice", A, ["pod", "events", "--since", "0"]);
  const types = r.jsonLines().map((e) => e.type);
  for (const t of ["repo.added", "head", "agent.joined", "agent.state"]) {
    assert.ok(types.includes(t), `event log has ${t}`);
  }
  const heads = r
    .jsonLines()
    .filter((e) => e.type === "head")
    .map((e) => e.data.sha);
  assert.equal(heads[0], c0);
  assert.equal(new Set(heads).size, heads.length, "no duplicate head events");
  const last = r.jsonLines().at(-1).seq;
  assert.equal(
    run("alice", A, ["pod", "events", "--since", String(last)]).stdout,
    "",
  );
  await bobDaemon.stop();
  r = run("bob", B, ["pod", "leave"]);
  assert.equal(r.json.ok, true);
  assert.ok(
    !(await api("GET", "/agents")).data.some(
      (a: { id: string }) => a.id === "bob",
    ),
    "bob is gone from the workspace",
  );
  assert.equal(run("alice", A, ["pod", "remove", "demo"]).json.ok, true);
  assert.equal(run("alice", A, ["pod", "remove", "demo"]).code, 1);
  assert.deepEqual((await api("GET", "/repos")).data, []);
});

test("the executable and its shebang work", () => {
  const r = spawnSync(CLI, ["version"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^coordinator /);
});
