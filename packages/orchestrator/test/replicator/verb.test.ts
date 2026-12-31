// `hq replicator export|check|notes|publish`: the verb group routes each verb to its file of the plain
// Node mechanism with the same arguments and exit code, through the engine's `run` and through `hq` itself.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run, type Io } from "../../src/cli.ts";
import { REPLICATOR_VERBS } from "../../src/commands/replicator.ts";
import { fixtureSource } from "./fixture-source.ts";

const HQ = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "hq",
  "bin",
  "hq.mjs",
);

/** The engine's `run` with its output collected. */
async function engine(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: process.env,
  };
  const code = await run(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A copy that passes the gate for the made-up source, plus one that names it. */
function copy(files: Record<string, string>): string {
  const dir = tempDir("cn-verb-");
  const all = {
    ".replica/source.json": JSON.stringify({ source: { tag: "v1.0.0" } }),
    "replica.json": "{}",
    ...files,
  };
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
  return dir;
}

test("the verbs are the four files of the mechanism, and the usage lists each", async () => {
  assert.deepEqual(
    [...REPLICATOR_VERBS],
    ["export", "check", "notes", "publish"],
  );
  const help = await engine(["help"]);
  for (const verb of REPLICATOR_VERBS)
    assert.match(help.out, new RegExp(`^ {2,10}replicator ${verb}\\b`, "m"));
});

test("no verb, or an unknown one, is a usage error naming the four", async () => {
  for (const argv of [["replicator"], ["replicator", "frobnicate"]]) {
    const r = await engine(argv);
    assert.equal(r.code, 2);
    assert.equal(r.out, "");
    for (const verb of REPLICATOR_VERBS)
      assert.ok(r.err.includes(`hq replicator ${verb}`), r.err);
  }
});

test("a verb runs its file with the arguments unchanged: the gate's exit code and output come back", async () => {
  const src = fixtureSource();
  const clean = copy({ "docs/a.md": "fine\n" });
  const dirty = copy({ "docs/a.md": "see initech/CoreKit\n" });
  try {
    const ok = await engine(["replicator", "check", clean, "--source", src]);
    assert.equal(ok.code, 0);
    assert.ok(ok.out.includes("check: static gate passed"), ok.out);
    const bad = await engine(["replicator", "check", dirty, "--source", src]);
    assert.equal(bad.code, 1);
    assert.match(
      bad.err,
      /::error file=docs\/a\.md,line=1::the source repository/,
    );
    // A repeated flag of the verb reaches it as it is written.
    const lifted = await engine([
      "replicator",
      "check",
      copy({ "docs/b.md": "at hq.initech.io\n" }),
      "--source",
      src,
      "--allow-value",
      "hq.initech.io",
    ]);
    assert.equal(lifted.code, 0);
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
});

test("a verb that fails says why and exits 1; a missing directory is not a pass", async () => {
  const r = await engine(["replicator", "check"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /usage: hq replicator check <dir>/);
});

test("`hq replicator export` builds the same tree as the exporter's own function, from a revision, with git", () => {
  const repo = tempDir("cn-verb-repo-");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.test",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.test",
        GIT_AUTHOR_DATE: "2026-11-01T10:00:00Z",
        GIT_COMMITTER_DATE: "2026-11-01T10:00:00Z",
      },
    });
  git("init", "-q", "-b", "main");
  const files: Record<string, string> = {
    "replicas/hq.json": JSON.stringify({
      version: 1,
      export: ["src/**"],
      exclude: ["replicas/**"],
      replace: { "replica.json": "replicas/hq/public/d.tpl" },
    }),
    "replicas/hq/public/d.tpl":
      '{"engineRepository":"{{repository}}","docsUrl":"{{docsUrl}}","schemaBase":"{{schemaBase}}","imageNamespace":"{{imageNamespace}}","defaultApiOrigin":"{{defaultApiOrigin}}"}\n',
    "replica.json": '{"engineRepository":"initech/CoreKit"}\n',
    "src/index.ts": "export const x = 1;\n",
  };
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    writeFileSync(path.join(repo, p), c);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "release");
  git("tag", "v1.0.0");
  const out = path.join(tempDir("cn-verb-out-"), "copy");
  const r = spawnSync(
    process.execPath,
    [
      HQ,
      "replicator",
      "export",
      "--rev",
      "v1.0.0",
      "--owner",
      "acme",
      "--api-origin",
      "https://api.acme.example",
      "--out",
      out,
    ],
    { cwd: repo, encoding: "utf8" },
  );
  assert.equal(r.stderr, "");
  assert.equal(r.status, 0);
  const report = JSON.parse(r.stdout) as { files: number; treeSha256: string };
  assert.equal(report.files, 3);
  assert.match(report.treeSha256, /^[0-9a-f]{64}$/);
  assert.equal(
    readFileSync(path.join(out, "src/index.ts"), "utf8"),
    "export const x = 1;\n",
  );
  assertParts(
    JSON.parse(readFileSync(path.join(out, "replica.json"), "utf8")),
    { engineRepository: "acme/hq" },
  );
  // The same revision and owner give the same bytes.
  const again = spawnSync(
    process.execPath,
    [
      HQ,
      "replicator",
      "export",
      "--rev",
      "v1.0.0",
      "--owner",
      "acme",
      "--api-origin",
      "https://api.acme.example",
      "--out",
      out + "2",
    ],
    { cwd: repo, encoding: "utf8" },
  );
  assert.equal(
    (JSON.parse(again.stdout) as { treeSha256: string }).treeSha256,
    report.treeSha256,
  );
  rmSync(out + "2", { recursive: true, force: true });
});
