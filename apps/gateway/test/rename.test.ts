// The CLI is called `coordinator`: one command, no shim, no second name. Beside it, what is kept: a person's
// saved sign-in is still found in `~/.config/gateway`, so nobody is logged out.
// The names the command had before are assembled below, so this file spells none of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { listen, tempDir } from "@clankerlabs/common/testing";
import { projectRoot, CLI, SERVER_CLI } from "./helpers.ts";

const COORDINATOR_ROOT = path.join(
  projectRoot,
  "..",
  "..",
  "packages",
  "coordinator",
);

const VERBS =
  "login|logout|whoami|token|tokens|revoke|mcp|board|agent|hook|pod|status|json|add|rm|sync|publish|peers|events|leave|serve|config|version|help";
// An earlier name followed by a verb, as something to type: after a backtick, a pipe, `$` or `(` (the docs guard,
// tests/docs-cli-commands.test.ts, covers the documents).
const EARLIER = ["gate" + "way", "re" + "layer"].join("|");
const COMMAND = new RegExp(`[\`$|(]\\s?(?:${EARLIER}) (${VERBS})\\b(?!:)`);

// Async: a test that serves HTTP in this process must not block its own event loop.
function coordinatorAsync(args: string[], env = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve) => {
      const c = spawn(process.execPath, [CLI, ...args], {
        env: { ...process.env, ...env },
      });
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => (stdout += d));
      c.stderr.on("data", (d) => (stderr += d));
      c.on("close", (status) => resolve({ status, stdout, stderr }));
    },
  );
}

function coordinator(args: string[], env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("the client package installs one command, coordinator, and the server's image one, gateway-server: no shim", () => {
  const client = JSON.parse(
    readFileSync(path.join(COORDINATOR_ROOT, "package.json"), "utf8"),
  );
  assert.deepEqual(client.bin, { coordinator: "./bin/coordinator.mjs" });
  assert.deepEqual(
    readdirSync(path.join(COORDINATOR_ROOT, "bin")),
    ["coordinator.mjs"],
    "one entry point, no shim",
  );
  const server = JSON.parse(
    readFileSync(path.join(projectRoot, "package.json"), "utf8"),
  );
  // The server's program is built, so no install links it: its image does.
  assert.equal(server.bin, undefined);
  assert.match(
    readFileSync(path.join(projectRoot, "Dockerfile"), "utf8"),
    /ln -s \/app\/dist\/gateway-server\.js \/usr\/local\/bin\/gateway-server\b/,
  );
  assert.equal(server.scripts.start, "node dist/gateway-server.js serve");
  assert.ok(SERVER_CLI.endsWith("dist/gateway-server.js"));
});

test("coordinator --help names itself everywhere and tells nobody to run another name", () => {
  const r = coordinator(["--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^coordinator \d+\.\d+\.\d+ \(server: /);
  assert.match(r.stdout, /\n\nBOARD\n {2}hq board/);
  assert.match(r.stdout, /\nIDENTITY\n {2}hq login/);
  assert.match(r.stdout, /hq board/);
  assert.doesNotMatch(
    r.stdout,
    COMMAND,
    "no earlier name left in the help page",
  );
  assert.equal(r.stderr, "", "no notice, no second name");
  for (const flag of ["-h", "help"])
    assert.equal(coordinator([flag]).stdout, r.stdout);
});

test("every message that tells a person to run a command says coordinator", () => {
  const files = [
    "src/server/serve.ts",
    "src/server/cli.ts",
    "src/index.ts",
    "src/auth/routes.ts",
    "src/board/routes.ts",
    "src/board/frontends.ts",
  ].map((f) => path.join(projectRoot, f));
  const sources = path.join(COORDINATOR_ROOT, "src");
  for (const f of readdirSync(sources, { recursive: true, encoding: "utf8" }))
    if (f.endsWith(".ts")) files.push(path.join(sources, f));
  for (const f of files)
    assert.doesNotMatch(readFileSync(f, "utf8"), COMMAND, f);
  assert.match(
    readFileSync(path.join(projectRoot, "src", "auth", "routes.ts"), "utf8"),
    /sign in with `hq login`/,
  );
  const r = coordinator(["pod", "add", "only"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: hq pod add/);
  // The pod's verbs are under `pod` only: the top-level words are unknown, like any other.
  const old = coordinator(["add", "only"]);
  assert.equal(old.status, 2);
  assert.match(old.stderr, /^error: unknown verb: add\n/);
  assert.match(coordinator(["bogus"]).stderr, /^error: unknown verb: bogus/);
  assert.match(
    coordinator(["--nope"]).stderr,
    /^error: `--nope` before a verb: options go after the verb/,
  );
});

test("a sign-in saved earlier is still the sign-in: same file, no logout", async () => {
  const home = tempDir("cb-rename-");
  const file = path.join(home, ".config", "gateway", "credentials.json");
  let seen = null;
  const srv = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/auth/config")
      return res.end(JSON.stringify({ mode: "github" }));
    if (req.url === "/auth/whoami") {
      seen = req.headers.authorization;
      return res.end(JSON.stringify({ login: "alice", agent: "alice" }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  const { url } = await listen(srv);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        servers: {
          [url]: { token: "cbt_saved_earlier", token_id: "t1", login: "alice" },
        },
      }),
      { mode: 0o600 },
    );
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: "",
      GATEWAY_CONFIG_DIR: "",
      GATEWAY_TOKEN: "",
      GATEWAY_SERVER: url,
    };
    const r = await coordinatorAsync(["whoami", "--quiet"], env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).login, "alice");
    assert.equal(seen, "Bearer cbt_saved_earlier", "the saved token was used");
    // Logging out edits the same file; no second config folder appears.
    const out = await coordinatorAsync(["logout", "--quiet"], env);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).servers, {});
    assert.ok(
      !existsSync(path.join(home, ".config", "coordinator")),
      "no new config folder",
    );
  } finally {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  }
});
