/**
 * Trying a change before it is approved, through the real `factory-start` and `factory-try`, a real tmux and a real
 * Postgres: the change runs at the app's own port on a copy of the database, and stopping it, a change that does not
 * start and one that is called off all leave the checkout, its data and nothing else.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { sleep, tempDir } from "@clankerlabs/common/testing";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const PG =
  ["15", "16", "17"]
    .map((v) => `/usr/lib/postgresql/${v}/bin`)
    .find((d) => fs.existsSync(path.join(d, "initdb"))) ?? "";
const haveTools =
  PG !== "" &&
  ["tmux", "jq", "flock", "git", "pgrep"].every(
    (t) => spawnSync("sh", ["-c", `command -v ${t}`]).status === 0,
  );

// Postgres refuses to run as root, which a sandbox may be.
const user = process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {};
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

const SERVER = (title: string) => `
const { execFileSync } = require("node:child_process");
const orders = (sql) => execFileSync("psql", ["-XAtqc", sql, process.env.DATABASE_URL]).toString().trim();
require("node:http").createServer((q, r) => {
  if (q.url === "/add") orders("INSERT INTO orders DEFAULT VALUES");
  r.end("${title} " + orders("SELECT count(*) FROM orders"));
}).listen(Number(process.env.APP_PORT), "127.0.0.1");
`;

(haveTools ? describe : describe.skip)("trying a change", () => {
  const dir = tempDir("try-change-");
  const repo = path.join(dir, "shop");
  const tries = path.join(dir, ".worktrees", ".try");
  const pg = path.join(dir, "pg");
  let env: NodeJS.ProcessEnv;
  let port = 0;
  let url = "";

  const run = (file: string, ...args: string[]): string =>
    execFileSync(file, args, {
      cwd: repo,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...user,
    }).trim();
  const commit = (title: string, server: string): string => {
    fs.writeFileSync(path.join(repo, "server.js"), server);
    run("git", "add", "-A");
    run("git", "commit", "-qm", title);
    return run("git", "rev-parse", "HEAD");
  };
  const page = (at = "/"): Promise<string> =>
    fetch(`http://127.0.0.1:${port}${at}`).then(
      (r) => r.text(),
      () => "",
    );
  const until = async (what: string, is: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 150; i++) {
      if (await is()) return;
      await sleep(200);
    }
    const log = path.join(tries, "shop.log");
    assert.fail(
      `${what}: ${fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""}`,
    );
  };
  const state = (): string => {
    const file = path.join(tries, "state");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  };
  const ask = (action: string, head = "") => {
    const tmp = path.join(tries, "asked.tmp");
    run(
      "sh",
      "-c",
      `printf %s "$1" > ${tmp} && mv ${tmp} ${tries}/shop.request`,
      "sh",
      JSON.stringify({ action, review: "rv_1", head }),
    );
  };
  const untouched = async () => {
    await until("the checkout's app is back", async () =>
      (await page()).startsWith("old "),
    );
    assert.equal(await page(), "old 3");
    assert.equal(
      run("psql", "-XAtqc", "SELECT datname FROM pg_database", url).includes(
        "try_",
      ),
      false,
    );
    assert.equal(run("git", "worktree", "list").split("\n").length, 1);
    assert.equal(fs.existsSync(path.join(dir, ".worktrees", "try")), false);
  };

  before(async () => {
    port = await freePort();
    const pgPort = await freePort();
    url = `postgresql://factory:factory@localhost:${pgPort}/app`;
    fs.mkdirSync(repo);
    fs.chmodSync(dir, 0o755);
    if (user.uid) {
      for (const d of [dir, repo]) fs.chownSync(d, user.uid, user.gid);
      // The folder `verify` keeps its run's files in is its own user's alone.
      fs.chmodSync(path.dirname(dir), fs.statSync(path.dirname(dir)).mode | 1);
    }
    const manifest = path.join(dir, "manifest.json");
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        repo: { path: repo, name: "shop", defaultBranch: "main" },
        env: { file: ".env.local" },
        services: {
          procfile: "Procfile.dev",
          tmuxSession: "dev",
          primary: "web",
          postgres: { databases: ["app"], exports: { DATABASE_URL: "app" } },
        },
        sync: { autoSyncSeconds: 0, branch: "main", restart: [] },
        hooks: { sync: [], provision: [{ name: "setup", run: "touch ready" }] },
        ports: [{ name: "web", port, default: true }],
        coordination: { space: "shop" },
        agents: { chat: { enabled: false } },
      }),
    );
    env = {
      PATH: `${path.join(ROOT, "images", "bin")}:${PG}:${path.dirname(process.execPath)}:${process.env.PATH}`,
      HOME: dir,
      SHELL: "/bin/bash",
      TMUX_TMPDIR: dir,
      FACTORY_MANIFEST: manifest,
      FACTORY_STATE_DIR: dir,
      FACTORY_POD_FILE: path.join(dir, "no-pod"),
      FACTORY_STATE_LIB: path.join(ROOT, "images", "lib", "state.sh"),
      FACTORY_WINDOW_LOCK_DIR: path.join(dir, "locks"),
      FACTORY_WATCHDOG_STATE_DIR: path.join(dir, "watchdog"),
      FACTORY_PG_DATA: pg,
      FACTORY_TRY_POLL: "0.2",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    run("initdb", "-D", pg, "-U", "postgres", "-A", "trust");
    run(
      ...(["pg_ctl", "-D", pg, "-l", path.join(dir, "pg.log")] as const),
      ...["-o", `-p ${pgPort} -k ${dir}`, "-w", "start"],
    );
    run(
      ...(["psql", "-Xqh", "localhost", "-p", `${pgPort}`] as const),
      ...["-U", "postgres", "-c"],
      "CREATE ROLE factory LOGIN CREATEDB PASSWORD 'factory'",
      ...["-c", "CREATE DATABASE app OWNER factory"],
    );
    run(
      ...(["psql", "-Xqc"] as const),
      "CREATE TABLE orders (id serial PRIMARY KEY); INSERT INTO orders SELECT FROM generate_series(1, 3)",
      url,
    );
    run("git", "init", "-qb", "main");
    fs.writeFileSync(
      path.join(repo, ".gitignore"),
      ".env.local\nready\nasked.tmp\n",
    );
    fs.writeFileSync(
      path.join(repo, "Procfile.dev"),
      "web: test -e ready && node server.js\n",
    );
    fs.writeFileSync(
      path.join(repo, ".env.local"),
      `DATABASE_URL='${url}'\nAPP_PORT=${port}\n`,
    );
    fs.writeFileSync(path.join(repo, "ready"), "");
    commit("old", SERVER("old"));
    run("factory-start");
    await until("the window is up", () =>
      fs.existsSync(path.join(tries, "shop.ready")),
    );
    await until("the app is up", async () => (await page()) === "old 3");
  });
  after(() => {
    spawnSync("tmux", ["kill-server"], { env, ...user });
    spawnSync(path.join(PG, "pg_ctl"), ["-D", pg, "-m", "immediate", "stop"], {
      env,
      ...user,
    });
  });

  it("runs the change at the app's own address on a copy of the data, and a stop puts everything back", async () => {
    run("git", "checkout", "-qb", "change");
    const head = commit("new", SERVER("new"));
    run("git", "checkout", "-q", "main");
    ask("start", head);
    await until("the change runs", () => state() === "RUNNING");
    assert.equal(await page("/add"), "new 4");
    assert.equal(
      run("psql", "-XAtqc", "SELECT count(*) FROM orders", url),
      "3",
    );

    // A container that starts again goes on with the change.
    run("tmux", "kill-session", "-t", "dev");
    await until("the app is down", async () => (await page()) === "");
    run("factory-start");
    await until("the change is back", async () => (await page()) === "new 4");

    // At once: the app may answer before the window that takes the stop is up.
    ask("stop");
    await until("it is stopped", () => state() === "");
    await untouched();

    // Called off while it is being made ready.
    ask("start", head);
    await until("it is being made ready", () => state() === "STARTING");
    ask("stop");
    await until("it is called off", () => state() === "");
    await untouched();
  });

  it("says why a change does not start, with nothing left of it", async () => {
    run("git", "checkout", "-qb", "broken");
    const head = commit("broken", "throw new Error('no such shop');\n");
    run("git", "checkout", "-q", "main");
    ask("start", head);
    await until("it failed", () => state() === "FAILED");
    const { text } = JSON.parse(
      fs.readFileSync(path.join(tries, "now.json"), "utf8"),
    ) as { text: string };
    assert.match(text, /no such shop/);
    assert.match(text, /the app stopped as soon as it started$/);
    await untouched();
  });
});
