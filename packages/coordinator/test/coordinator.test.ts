// The coordinator client on its own: no server, no dependency. What needs a server (sign-in, the
// boards, sync, the agent runner against a real gateway) is tested in apps/gateway/test, which
// links this package.
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = path.join(root, "bin", "coordinator.mjs");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const run = (...args: string[]) =>
  spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });

test("the package is the client only: one command, no dependency, the board pin declared", () => {
  assert.deepEqual(pkg.bin, { coordinator: "./bin/coordinator.mjs" });
  assert.deepEqual(readdirSync(path.join(root, "bin")), ["coordinator.mjs"]);
  assert.equal(
    pkg.dependencies,
    undefined,
    "a pod runs it with no node_modules",
  );
  assert.deepEqual(
    Object.keys(pkg.devDependencies),
    ["@clankerlabs/common"],
    "for its tests alone",
  );
  assert.match(
    pkg.config.board,
    /^\d+\.\d+\.\d+$/,
    "the upstream board version this client is tested with, exact",
  );
});

test("every module imports only its siblings and node: (the pod has no node_modules)", () => {
  const files = [
    ...readdirSync(path.join(root, "src"), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((f) => f.isFile())
      .map((f) => path.join(f.parentPath, f.name)),
    bin,
  ];
  for (const f of files) {
    for (const m of readFileSync(f, "utf8").matchAll(
      /^(?:import|export)\b[^'"\n]*from\s+["']([^"']+)["']/gm,
    )) {
      assert.ok(
        m[1]!.startsWith("node:") ||
          m[1]!.startsWith("./") ||
          m[1]!.startsWith("../"),
        `${path.relative(root, f)} imports ${m[1]}`,
      );
    }
  }
});

test("--help and version name coordinator, and the server's commands are gone", () => {
  const help = run("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^coordinator \d+\.\d+\.\d+ /);
  assert.doesNotMatch(help.stdout, /RUN A SERVER/);
  for (const v of [run("version"), run("--version")])
    assert.equal(v.stdout, `coordinator ${pkg.version}\n`);
  for (const verb of ["serve", "config"]) {
    const r = run(verb);
    assert.equal(r.status, 2, verb);
    assert.match(r.stderr, new RegExp(`^error: unknown verb: ${verb}\n`));
  }
});

// ---- the verb table (src/commands/table.ts) --------------------------------------------------------------

import {
  VERBS,
  TOP_WORDS,
  findVerb,
  parseVerb,
  usageOf,
  UsageError,
} from "../src/commands/table.ts";

test("every verb reads its own options, strict, and the usage comes from the same row", () => {
  assert.deepEqual([...TOP_WORDS].sort(), [
    "agent",
    "board",
    "help",
    "hook",
    "login",
    "logout",
    "mcp",
    "pod",
    "token",
    "version",
    "whoami",
    "worktree",
  ]);
  for (const [path, entry] of Object.entries(VERBS)) {
    assert.ok(entry.group && entry.summary, path);
    assert.match(
      usageOf(path),
      new RegExp(`^usage: hq ${path}( |$)`, "m"),
      path,
    );
    for (const name of Object.keys(entry.options))
      assert.match(
        name,
        /^[a-z]+(-[a-z]+)*$/,
        `${path} --${name} is --kebab-case`,
      );
    // No option is a token on the command line (ps shows it): a token comes from the environment or stdin.
    assert.ok(!("token" in entry.options), `${path} takes no --token`);
  }
  assert.deepEqual(findVerb(["pod", "status", "--json"]), {
    path: "pod status",
    entry: VERBS["pod status"],
    rest: ["--json"],
  });
  assert.equal(findVerb(["pod"]).entry, null, "a group without its verb");
  assert.equal(
    findVerb(["--server", "x", "login"]).path,
    "",
    "options go after the verb",
  );
  assert.deepEqual(
    { ...parseVerb("pod events", ["--since", "3", "--follow"]).values },
    { since: "3", follow: true },
  );
  for (const [path, args, why] of [
    ["login", ["--force", "--since", "3"], /unknown option --force/],
    ["login", ["--token", "t"], /unknown option --token/],
    ["pod status", ["--once"], /unknown option --once/],
    ["token create", [], /needs --name/],
    ["token create", ["--name"], /--name needs a value/],
    ["pod sync", ["--once=yes"], /--once takes no value/],
    ["pod add", ["only"], /needs <name> <url> \[branch\]/],
    ["pod remove", ["a", "b"], /at most 1 argument/],
    ["agent clear", ["--label", "x"], /unknown option --label/],
  ] as [string, string[], RegExp][]) {
    assert.throws(
      () => parseVerb(path, args),
      (e) => e instanceof UsageError && why.test(e.message),
      `${path} ${args.join(" ")}`,
    );
  }
  assert.equal(parseVerb("pod sync", ["-h"]).help, true);
});

test("token revoke takes exactly one of <id> or --all, and --all needs --yes", () => {
  const id = "t0123456789ab";
  assert.deepEqual(parseVerb("token revoke", [id]).positionals, [id]);
  const all = parseVerb("token revoke", ["--all", "--yes"]);
  assert.deepEqual({ ...all.values }, { all: true, yes: true });
  assert.deepEqual(all.positionals, []);
  for (const [args, why] of [
    [[], /needs <id> or --all/],
    [["--yes"], /needs <id> or --all/],
    [[id, "--all", "--yes"], /<id> or --all, not both/],
    [["--all"], /--all needs --yes/],
    [[id, "--yes"], /--yes goes with --all/],
    [[id, "other"], /at most 1 argument/],
  ] as [string[], RegExp][])
    assert.throws(
      () => parseVerb("token revoke", args),
      (e) =>
        e instanceof UsageError &&
        e.path === "token revoke" &&
        why.test(e.message),
      args.join(" "),
    );
  assert.equal(
    parseVerb("token revoke", ["-h"]).help,
    true,
    "help needs neither",
  );
  assert.match(
    usageOf("token revoke"),
    /^usage: hq token revoke \[<id>\] \[--all\] \[--yes\]/m,
  );
  // Other verbs keep their own arity: the rule is this row's.
  assert.throws(() => parseVerb("hook revoke", []), /needs <id>/);
});

test("hq token revoke --all without --yes exits 2 and calls nothing", () => {
  const r = run("token", "revoke", "--all");
  assert.equal(r.status, 2);
  assert.match(
    r.stderr,
    /^error: hq token revoke --all needs --yes\n\nusage: hq token revoke/,
  );
});

test("the command line: an unknown verb or option exits 2 with the verb's usage, --help exits 0", () => {
  const login = run("login", "--force", "--since", "3");
  assert.equal(login.status, 2);
  assert.match(
    login.stderr,
    /^error: unknown option --force\n\nusage: hq login/,
  );
  const tokenFlag = run("token", "list", "--token", "secret-value");
  assert.equal(tokenFlag.status, 2, "--token is gone");
  assert.match(tokenFlag.stderr, /unknown option --token/);
  assert.doesNotMatch(tokenFlag.stderr, /secret-value/);
  const before = run("--server", "http://x", "login");
  assert.equal(before.status, 2);
  assert.match(before.stderr, /options go after the verb/);
  for (const args of [
    ["pod", "sync", "--help"],
    ["pod", "sync", "-h"],
    ["pod", "--help"],
    ["help", "pod", "sync"],
  ]) {
    const r = run(...args);
    assert.equal(r.status, 0, args.join(" "));
    assert.match(r.stdout, /^usage: hq pod /, args.join(" "));
  }
});

test("login and logout refuse inside a pod (its broker socket is there), whoever types them, and say where to sign in", () => {
  const dir = tempDir("coordinator-pod-");
  try {
    const sock = path.join(dir, "broker.sock");
    // any file stands for the socket: the program only asks whether it exists
    writeFileSync(sock, "");
    for (const verb of ["login", "logout"]) {
      const r = spawnSync(process.execPath, [bin, verb], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_BROKER_SOCKET: sock },
      });
      assert.equal(r.status, 1, verb);
      assert.match(r.stderr, /on your own machine, not in a pod/, verb);
    }
    const away = spawnSync(process.execPath, [bin, "logout"], {
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_BROKER_SOCKET: path.join(dir, "none"),
        HOME: dir,
      },
    });
    assert.doesNotMatch(away.stderr, /not in a pod/, "no socket, no refusal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- what a token may be sent over, and what a name may be ----------------------------------------

import { cleartextProblem, isLoopback } from "../src/client/gateways.ts";
import { repoNameProblem } from "../src/repositories/repo-spec.ts";
import { githubBase, scopeProblem } from "../src/client/github-sign-in.ts";
import { timedFetch } from "../src/client/http.ts";

test("a token goes over https, or over http to this machine only", () => {
  for (const h of [
    "localhost",
    "127.0.0.1",
    "127.9.8.7",
    "[::1]",
    "::1",
    "LOCALHOST",
  ])
    assert.equal(isLoopback(h), true, h);
  for (const h of [
    "128.0.0.1",
    "example.com",
    "localhost.example.com",
    "[::2]",
    "10.0.0.1",
  ])
    assert.equal(isLoopback(h), false, h);
  assert.equal(cleartextProblem("https://api.example.com"), null);
  assert.equal(cleartextProblem("http://127.0.0.1:9876"), null);
  assert.equal(cleartextProblem("http://[::1]:9876/x"), null);
  assert.match(cleartextProblem("http://api.example.com")!, /plain http/);
  assert.match(cleartextProblem("http://10.0.0.5:9876")!, /plain http/);
});

test("a repository's name is a folder name, refused before a path is built from it", () => {
  for (const ok of ["demo", "my.repo", "A_b-1"])
    assert.equal(repoNameProblem(ok), null, ok);
  for (const bad of [
    "",
    ".",
    "..",
    "../x",
    "a/b",
    ".hidden",
    "-x",
    "__proto__",
    "a b",
    "x".repeat(129),
    7,
    null,
  ])
    assert.ok(repoNameProblem(bad), String(bad));
});

test("sign-in talks to github.com unless the person names another, and refuses a scope wider than read:org", () => {
  assert.equal(githubBase(""), "https://github.com");
  assert.equal(githubBase("ghe.acme.example"), "https://ghe.acme.example");
  assert.equal(
    githubBase("https://ghe.acme.example/"),
    "https://ghe.acme.example",
  );
  assert.equal(
    githubBase("http://127.0.0.1:4000"),
    "http://127.0.0.1:4000",
    "a GitHub on this machine (the tests)",
  );
  for (const bad of [
    "http://ghe.acme.example",
    "https://u:p@ghe.acme.example",
    "https://ghe.acme.example/x",
    "ftp://x",
  ])
    assert.throws(() => githubBase(bad), /--github-host/, bad);
  assert.equal(scopeProblem(""), null);
  assert.equal(scopeProblem(undefined), null);
  assert.equal(scopeProblem("read:org"), null);
  assert.match(
    scopeProblem("read:org repo")!,
    /asks GitHub for repo, more than a sign-in needs/,
  );
  assert.match(scopeProblem("admin:org,user")!, /admin:org, user/);
});

test("every request has an end: one that does not answer in time fails and names the server", async () => {
  const sockets = new Set<Socket>();
  const silent = createServer(() => {});
  silent.on("connection", (s) => sockets.add(s));
  const { url } = await listen(silent);
  try {
    await assert.rejects(
      timedFetch(`${url}/x`, { timeoutMs: 150 }),
      new RegExp(
        `^Error: ${url.replace(/[.]/g, "\\.")} did not answer in 0\\.15 s$`,
      ),
    );
    // A caller's own cancellation still ends it first, with the caller's reason.
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    await assert.rejects(
      timedFetch(`${url}/x`, { signal: stop.signal, timeoutMs: 5000 }),
      (e: Error) => e.name === "AbortError",
    );
    // A token is never sent over plain http to another machine: refused before anything is sent.
    await assert.rejects(
      timedFetch("http://example.invalid/x", { secret: true }),
      /plain http/,
    );
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => silent.close(resolve));
  }
});

/** A gateway on loopback that answers `routes[METHOD path]` (a body, or a function of the request). */
async function fakeGateway(routes: Record<string, object>) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => {
      const r = routes[`${req.method} ${req.url!.split("?")[0]}`];
      res.setHeader("content-type", "application/json");
      if (!r) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ code: "not_found" }));
      }
      res.end(JSON.stringify(typeof r === "function" ? r(req) : r));
    });
  });
  const { url } = await listen(server);
  return {
    url,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
const runAsync = (args: string[], env = {}, input = "") =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve) => {
      const c = spawn(process.execPath, [bin, ...args], {
        env: {
          ...process.env,
          GATEWAY_TOKEN: "",
          GATEWAY_CONFIG_DIR: tempDir("coord-cfg-"),
          ...env,
        },
      });
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => (stdout += d));
      c.stderr.on("data", (d) => (stderr += d));
      c.stdin.end(input);
      c.on("close", (code) => resolve({ code, stdout, stderr }));
    },
  );

test("login refuses a plain-http gateway elsewhere, another GitHub it was not told of, and a wide scope, before any code is shown", async () => {
  const http = await runAsync([
    "login",
    "--server",
    "http://gateway.example.invalid",
  ]);
  assert.equal(http.code, 1);
  assert.match(
    http.stderr,
    /^error: http:\/\/gateway\.example\.invalid is plain http/,
  );
  const config = {
    mode: "github",
    github: {
      client_id: "Iv1.x",
      url: "https://github.com",
      scope: "read:org repo",
    },
  };
  const gw = await fakeGateway({ "GET /auth/config": () => config });
  try {
    const wide = await runAsync(["login", "--server", gw.url]);
    assert.equal(wide.code, 1);
    assert.match(
      wide.stderr,
      /the gateway asks GitHub for repo, more than a sign-in needs/,
    );
    config.github = {
      client_id: "Iv1.x",
      url: "https://ghe.elsewhere.example",
      scope: "",
    };
    const other = await runAsync(["login", "--server", gw.url]);
    assert.equal(other.code, 1);
    assert.match(
      other.stderr,
      /signs in through https:\/\/ghe\.elsewhere\.example, not github\.com: .*hq login --github-host ghe\.elsewhere\.example/,
    );
    assert.deepEqual(
      gw.seen,
      ["GET /auth/config", "GET /auth/config"],
      "nothing but the config was asked; no code was shown",
    );
    assert.doesNotMatch(wide.stderr + other.stderr, /enter the code/);
  } finally {
    await gw.close();
  }
});

test("a token is read from stdin with --token-stdin, and never sent over plain http to another machine", async () => {
  const gw = await fakeGateway({
    "GET /auth/config": {
      mode: "github",
      github: { client_id: "x", url: "https://github.com", scope: "" },
    },
    "GET /auth/whoami": (req: { headers: { authorization: string } }) => ({
      agent:
        req.headers.authorization === "Bearer cbt_from_stdin"
          ? "ada.bot"
          : "nobody",
    }),
  });
  try {
    const r = await runAsync(
      ["whoami", "--server", gw.url, "--token-stdin"],
      {},
      "cbt_from_stdin\n",
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).agent, "ada.bot");
    const empty = await runAsync([
      "whoami",
      "--server",
      gw.url,
      "--token-stdin",
    ]);
    assert.equal(empty.code, 2);
    assert.match(empty.stderr, /--token-stdin: no token on stdin/);
  } finally {
    await gw.close();
  }
  const far = await runAsync(
    ["pod", "status", "--server", "http://gateway.example.invalid"],
    { GATEWAY_TOKEN: "cbt_x" },
  );
  assert.equal(far.code, 1);
  assert.match(far.stderr, /plain http/);
  assert.doesNotMatch(far.stderr, /cbt_x/);
});

test("sync refuses a repository whose name is not a folder name, and builds no path from it", async () => {
  const root = tempDir("coord-sync-");
  const repos = [
    {
      name: "../escape",
      url: "https://example.invalid/x.git",
      branch: "main",
      head: null,
    },
  ];
  const gw = await fakeGateway({
    "GET /w/default/": { repos },
    "POST /w/default/agents/ada/heartbeat": { ok: true },
  });
  try {
    const r = await runAsync([
      "pod",
      "sync",
      "--once",
      "--server",
      gw.url,
      "--agent",
      "ada",
      "--root",
      path.join(root, "w"),
    ]);
    assert.equal(r.code, 1, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report["../escape"].status, "error");
    assert.match(
      report["../escape"].detail,
      /not syncing "..\/escape": `name` is a folder name/,
    );
    assert.equal(existsSync(path.join(root, "escape")), false);
    const pub = await runAsync([
      "pod",
      "publish",
      "../escape",
      "--server",
      gw.url,
      "--agent",
      "ada",
      "--root",
      path.join(root, "w"),
    ]);
    assert.equal(pub.code, 1);
    assert.match(pub.stderr, /`name` is a folder name/);
  } finally {
    await gw.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the exports name existing modules, and each loads", async () => {
  for (const [key, target] of Object.entries<string>(pkg.exports)) {
    if (key.includes("*") || key.endsWith("package.json")) continue;
    assert.ok(existsSync(path.join(root, target)), `${key} -> ${target}`);
  }
  const spec = await import(
    "@clankerlabs/coordinator/repositories/repo-spec"
  ).catch(() => import("../src/repositories/repo-spec.ts"));
  assert.equal(typeof spec.branchProblem, "function");
  assert.equal(typeof spec.repoUrlProblem, "function");
});

// ---- GitHub sign-in (device flow) --------------------------------------------------------------

import { createServer } from "node:http";
import { githubDeviceFlow } from "../src/client/github-sign-in.ts";
import { listen, tempDir } from "@clankerlabs/common/testing";
import type { Socket } from "node:net";

/** A GitHub that answers the poll with `script`, in order: a status, or a body. */
async function fakeGithub(
  script: (
    | number
    | { error: string; interval?: number; token?: undefined }
    | { token: string; error?: undefined }
  )[],
  { expiresIn = 60 } = {},
) {
  const polls: (
    | number
    | { error: string; interval?: number; token?: undefined }
    | { token: string; error?: undefined }
  )[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/login/device/code") {
        res.setHeader("content-type", "application/json");
        return res.end(
          JSON.stringify({
            device_code: "dc",
            user_code: "ABCD-1234",
            verification_uri: "https://github.test/device",
            interval: 0,
            expires_in: expiresIn,
          }),
        );
      }
      const next = script[polls.length] ?? { token: "gho_done" };
      polls.push(next);
      if (typeof next === "number") {
        res.statusCode = next;
        return res.end("unavailable");
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(next.token ? { access_token: next.token } : next));
    });
  });
  const { url } = await listen(server);
  return {
    url,
    polls,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}
const flow = (
  github: {
    url: string;
    polls: (
      | number
      | { error: string; interval?: number; token?: undefined }
      | { token: string; error?: undefined }
    )[];
    stop: () => Promise<unknown>;
  },
  over = {},
) =>
  githubDeviceFlow({
    clientId: "cid",
    githubUrl: github.url,
    onCode: () => {},
    sleep: async () => {},
    ...over,
  });

test("sign-in waits for approval through pending and slow_down, and returns the token", async () => {
  const github = await fakeGithub([
    { error: "authorization_pending" },
    { error: "slow_down", interval: 1 },
    { token: "gho_ok" },
  ]);
  try {
    assert.equal(await flow(github), "gho_ok");
  } finally {
    await github.stop();
  }
});

test("sign-in goes on through a poll that GitHub could not answer, while the person approves", async () => {
  const github = await fakeGithub([
    503,
    { error: "authorization_pending" },
    502,
    502,
    { token: "gho_late" },
  ]);
  try {
    assert.equal(
      await flow(github),
      "gho_late",
      "a few unanswered polls do not end the sign-in",
    );
  } finally {
    await github.stop();
  }
});

test("sign-in gives up when GitHub keeps not answering, and says so", async () => {
  const github = await fakeGithub(Array(40).fill(503));
  try {
    await assert.rejects(flow(github), /GitHub answered 503/);
    assert.ok(
      github.polls.length < 20,
      "it stops after a bounded run of failures",
    );
  } finally {
    await github.stop();
  }
});

test("sign-in ends at once when the person refuses, and when the code expires", async () => {
  const denied = await fakeGithub([{ error: "access_denied" }]);
  try {
    await assert.rejects(flow(denied), /cancelled on GitHub/);
  } finally {
    await denied.stop();
  }
  const expired = await fakeGithub([], { expiresIn: -1 });
  try {
    await assert.rejects(flow(expired), /expired before it was approved/);
  } finally {
    await expired.stop();
  }
});

test("a path segment from outside is one segment: encoded, and never empty, `.` or `..`", async () => {
  const { pathSegment } = await import("../src/client/http.ts");
  assert.equal(pathSegment("a/b c"), "a%2Fb%20c");
  for (const bad of ["", ".", ".."])
    assert.throws(
      () => pathSegment(bad),
      /segment|id|name|path/i,
      JSON.stringify(bad),
    );
});
