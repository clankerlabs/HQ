// `hq replicator export|check|notes|publish`: the verb group routes each verb to its file of the plain
// Node mechanism with the same arguments and exit code, through the engine's `run` and through `hq` itself.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { run, type Io } from "../../src/cli";
import { REPLICATOR_VERBS } from "../../src/replicator";
import { fixtureSource } from "./fixture-source";

const HQ = path.resolve(__dirname, "..", "..", "..", "hq", "bin", "hq.mjs");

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
const tmp = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A copy that passes the gate for the made-up source, plus one that names it. */
function copy(files: Record<string, string>): string {
  const dir = tmp("cn-verb-");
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
  expect([...REPLICATOR_VERBS]).toEqual([
    "export",
    "check",
    "notes",
    "publish",
  ]);
  const help = await engine(["help"]);
  for (const verb of REPLICATOR_VERBS)
    expect(help.out).toMatch(new RegExp(`^ {2,10}replicator ${verb}\\b`, "m"));
});

test("no verb, or an unknown one, is a usage error naming the four", async () => {
  for (const argv of [["replicator"], ["replicator", "frobnicate"]]) {
    const r = await engine(argv);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    for (const verb of REPLICATOR_VERBS)
      expect(r.err).toContain(`hq replicator ${verb}`);
  }
});

test("a verb runs its file with the arguments unchanged: the gate's exit code and output come back", async () => {
  const src = fixtureSource();
  const clean = copy({ "docs/a.md": "fine\n" });
  const dirty = copy({ "docs/a.md": "see initech/CoreKit\n" });
  try {
    const ok = await engine(["replicator", "check", clean, "--source", src]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("check: static gate passed");
    const bad = await engine(["replicator", "check", dirty, "--source", src]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(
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
    expect(lifted.code).toBe(0);
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
});

test("a verb that fails says why and exits 1; a missing directory is not a pass", async () => {
  const r = await engine(["replicator", "check"]);
  expect(r.code).toBe(1);
  expect(r.err).toMatch(/usage: hq replicator check <dir>/);
});

test("`hq replicator export` builds the same tree as the exporter's own function, from a revision, with git", () => {
  const repo = tmp("cn-verb-repo-");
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
  const out = path.join(tmp("cn-verb-out-"), "copy");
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
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  const report = JSON.parse(r.stdout) as { files: number; treeSha256: string };
  expect(report.files).toBe(3);
  expect(report.treeSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(readFileSync(path.join(out, "src/index.ts"), "utf8")).toBe(
    "export const x = 1;\n",
  );
  expect(
    JSON.parse(readFileSync(path.join(out, "replica.json"), "utf8")),
  ).toMatchObject({ engineRepository: "acme/hq" });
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
  expect((JSON.parse(again.stdout) as { treeSha256: string }).treeSha256).toBe(
    report.treeSha256,
  );
  rmSync(out + "2", { recursive: true, force: true });
}, 60_000);
