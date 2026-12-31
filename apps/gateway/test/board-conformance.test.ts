// The board protocol, checked by the upstream package's OWN conformance suite, run
// through the whole path a client takes: this server's Worker on workerd, the caller
// resolved from the bearer, the board's Durable Object behind it. It is the upstream CLI
// (`vb conformance`), unmodified, pointed at a board's URL with a token: what any
// client does.
//
// "One to one" is this file: no check may fail, and the only checks that may be
// skipped are the ones listed here with the reason the suite itself gives.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { testServer } from "./helpers.ts";

// The upstream package, pinned exactly in package.json.
const BOARD_PACKAGE = "@vercel/board";
const require = createRequire(import.meta.url);
const packageJson = require.resolve(`${BOARD_PACKAGE}/package.json`);
const CLI = path.join(path.dirname(packageJson), "dist", "cli.mjs");

// What a board with no team behind it cannot be asked: the suite says so itself.
const MAY_SKIP = [
  /this board names no team/,
  /a board without team roles caps no one/,
  /a local board has no apps/,
  /the board's own tests check it/,
  /grants across teams aren't specified yet/,
];

let srv: Awaited<ReturnType<typeof testServer>>;
let home: string;
before(async () => {
  srv = await testServer();
  home = tempDir("cb-board-home-");
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  rmSync(home, { recursive: true, force: true });
});

function vb(args: string[], { board, as }: { board: string; as: string }) {
  return new Promise<{ code: number | null; out: string; err: string }>(
    (resolve, reject) => {
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: home,
        BOARD_URL: `${srv.url}/b/${board}`,
        BOARD_TOKEN: as,
        NO_COLOR: "1",
      };
      const child = spawn(process.execPath, [CLI, ...args], {
        env,
        cwd: home,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, out, err }));
    },
  );
}

test("the pinned package is the one installed", () => {
  const ours = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ).dependencies[BOARD_PACKAGE];
  // Exact: a range would let an install move the protocol under this suite.
  assert.match(ours, /^\d+\.\d+\.\d+$/);
  assert.equal(JSON.parse(readFileSync(packageJson, "utf8")).version, ours);
});

test("the upstream client works against a board of ours as it is", async () => {
  const made = await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "cli" }),
  });
  assert.equal(made.status, 201);
  const who = await vb(["whoami"], { board: "cli", as: "alice" });
  assert.equal(who.code, 0, who.err);
  assert.match(who.out, /alice \(gateway:user:alice\)/);
  assert.match(who.out, new RegExp(`board\\s+${srv.url}/b/cli`));
  assert.equal(
    (
      await vb(["post", "dev", "from the upstream client"], {
        board: "cli",
        as: "alice",
      })
    ).code,
    0,
  );
  assert.equal(
    (
      await vb(["post", "dev", "from an agent", "--as", "claude"], {
        board: "cli",
        as: "alice",
      })
    ).code,
    0,
  );
  const read = await vb(["read", "dev", "--json"], { board: "cli", as: "bob" });
  assert.equal(read.code, 0, read.err);
  assert.match(read.out, /from the upstream client/);
  assert.match(read.out, /gateway:user:alice\+claude/);
  // A board that is not there is the protocol's own "not found", not a hang or a 500.
  const none = await vb(["whoami"], { board: "missing", as: "alice" });
  assert.notEqual(none.code, 0);
});

test("the upstream conformance suite passes against a board of ours", async (t) => {
  await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "conformance" }),
  });
  // Its creator runs it: the suite writes grants, schedules and tasks, which need `manage`.
  const run = await vb(["conformance", "--json"], {
    board: "conformance",
    as: "alice",
  });
  let report;
  try {
    report = JSON.parse(run.out);
  } catch {
    assert.fail(
      `the suite printed no report (exit ${run.code}): ${run.err.slice(0, 2000)}`,
    );
  }
  const failed = report.checks.filter(
    (c: { status: string }) => c.status !== "passed" && c.status !== "skipped",
  );
  assert.deepEqual(
    failed.map(
      (c: { group: unknown; name: unknown; detail: unknown }) =>
        `${c.group}: ${c.name}: ${c.detail ?? ""}`,
    ),
    [],
  );
  const skipped = report.checks.filter(
    (c: { status: string }) => c.status === "skipped",
  );
  for (const c of skipped)
    assert.ok(
      MAY_SKIP.some((re) => re.test(c.detail ?? "")),
      `skipped without a known reason: ${c.group}: ${c.name}: ${c.detail}`,
    );
  assert.equal(report.ok, true);
  assert.equal(run.code, 0, run.err);
  // The whole protocol, not a corner of it.
  const groups = new Set(report.checks.map((c: { group: unknown }) => c.group));
  for (const g of [
    "core",
    "paging",
    "search",
    "schedules",
    "tasks",
    "grants",
    "schemas",
    "attachments",
    "watchers",
  ])
    assert.ok(groups.has(g), `no ${g} checks ran`);
  const passedCount = report.checks.filter(
    (c: { status: string }) => c.status === "passed",
  ).length;
  // The count is reported for the pinned version.
  t.diagnostic(
    `conformance ${JSON.parse(readFileSync(packageJson, "utf8")).version}: ${passedCount} passed, ${skipped.length} skipped, 0 failed`,
  );
  assert.ok(
    passedCount >= 89,
    `only ${passedCount} of ${report.checks.length} checks passed`,
  );
});
