// Opening a review from a pod (src/board/review.ts): real git against a bare folder as origin, and a gateway
// that is a few lines of node:http on loopback in open mode, keeping reviews the way
// apps/gateway/src/workspace/reviews.ts numbers them. Nothing leaves the machine.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  commitFile,
  git,
  standIn,
  tempDir,
  type Json,
  listen,
} from "@clankerlabs/common/testing";
import { createClient } from "../src/client/client.ts";
import {
  PATCH_MAX,
  ReviewRefused,
  defaultBase,
  listReviews,
  openReview,
  readRange,
  repoDir,
  reviseReview,
  showReview,
} from "../src/board/review.ts";
import { parseBoardArgs } from "../src/commands/board.ts";

const bin = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "bin",
  "coordinator.mjs",
);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
/** A bare origin with `main` (one commit), and a clone of it at `<root>/demo` (origin/HEAD set). */
function world() {
  const root = tempDir("coord-review-");
  const origin = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", "--initial-branch=main", origin);
  const seed = path.join(root, "seed");
  git(root, "init", "-q", "--initial-branch=main", seed);
  commitFile(seed, "README.md", "# demo\n", "initial");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main");
  const work = path.join(root, "pod");
  mkdirSync(work);
  git(work, "clone", "-q", origin, "demo");
  const dir = path.join(work, "demo");
  return {
    root,
    origin,
    seed,
    work,
    dir,
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** `dir` on a branch `feature` with one pushed commit of `file`. */
function pushedFeature(
  dir: string,
  file = "src/a.js",
  text = "export const a = 1;\n",
) {
  git(dir, "checkout", "-q", "-b", "feature");
  const head = commitFile(dir, file, text, "adds a");
  git(dir, "push", "-q", "-u", "origin", "feature");
  return head;
}

test("a dirty tree is refused: uncommitted changes in a tracked file; an untracked file is not a reason", async () => {
  const w = world();
  try {
    pushedFeature(w.dir);
    writeFileSync(path.join(w.dir, "scratch.txt"), "not tracked\n");
    assert.equal(
      (await readRange(w.dir)).files.length,
      1,
      "an untracked file does not block",
    );
    writeFileSync(path.join(w.dir, "README.md"), "# changed, not committed\n");
    await assert.rejects(
      readRange(w.dir),
      (e) =>
        e instanceof ReviewRefused &&
        e.code === "dirty" &&
        /uncommitted changes in 1 tracked file.*commit and push/.test(
          e.message,
        ),
    );
    git(w.dir, "add", "README.md");
    await assert.rejects(
      readRange(w.dir),
      (e: NodeJS.ErrnoException) => e.code === "dirty",
      "staged is not committed either",
    );
  } finally {
    w.done();
  }
});

test("a HEAD no remote branch contains is refused: push first", async () => {
  const w = world();
  try {
    pushedFeature(w.dir);
    const local = commitFile(w.dir, "src/b.js", "b\n", "not pushed");
    await assert.rejects(
      readRange(w.dir),
      (e) =>
        e instanceof ReviewRefused &&
        e.code === "unpushed" &&
        e.message.includes(local.slice(0, 10)) &&
        /push it first/.test(e.message),
    );
    git(w.dir, "push", "-q", "origin", "feature");
    assert.equal((await readRange(w.dir)).head, local);
  } finally {
    w.done();
  }
});

test("the range is base...HEAD: what the branch added since it left the base, not what the base did since", async () => {
  const w = world();
  try {
    const head = pushedFeature(w.dir, "src/a.js", "one\ntwo\n");
    // main moves on after the branch left it.
    const later = commitFile(
      w.seed,
      "MAIN_ONLY.md",
      "later on main\n",
      "main moves on",
    );
    git(w.seed, "push", "-q", "origin", "main");
    git(w.dir, "fetch", "-q", "origin");
    assert.equal(
      await defaultBase(w.dir),
      "main",
      "the remote's default branch",
    );
    const r = await readRange(w.dir);
    assert.equal(r.base, "main");
    assert.equal(r.base_sha, later, "origin/main, as last fetched");
    assert.equal(r.head, head);
    assert.notEqual(r.merge_base, later);
    assert.deepEqual(r.files, [
      { path: "src/a.js", status: "A", added: 2, removed: 0 },
    ]);
    assert.match(r.patch, /^diff --git a\/src\/a\.js b\/src\/a\.js\n/);
    assert.match(r.patch, /\n\+one\n\+two\n/);
    assert.doesNotMatch(r.patch, /MAIN_ONLY/);
    // A base named outright, and one that is not there.
    commitFile(w.dir, "src/a.js", "one\n2\n", "edits a");
    git(w.dir, "push", "-q", "origin", "feature");
    const one = await readRange(w.dir, { base: head });
    assert.deepEqual(one.files, [
      { path: "src/a.js", status: "M", added: 1, removed: 1 },
    ]);
    await assert.rejects(
      readRange(w.dir, { base: "nope" }),
      (e: NodeJS.ErrnoException) => e.code === "no_base",
    );
    // Nothing between base and HEAD: nothing to review.
    git(w.dir, "checkout", "-q", "main");
    git(w.dir, "merge", "-q", "--ff-only", "origin/main");
    await assert.rejects(
      readRange(w.dir),
      (e: NodeJS.ErrnoException) => e.code === "empty",
    );
  } finally {
    w.done();
  }
});

test("a secret-looking path is listed as withheld with its counts and no hunk; credential-shaped text is redacted", async () => {
  const w = world();
  try {
    git(w.dir, "checkout", "-q", "-b", "feature");
    writeFileSync(path.join(w.dir, ".env"), "DATABASE_PASSWORD=hunter2\n");
    mkdirSync(path.join(w.dir, "config"));
    writeFileSync(
      path.join(w.dir, "config", "credentials.json"),
      '{"key": "s3cr3t"}\n',
    );
    writeFileSync(
      path.join(w.dir, "app.js"),
      "const token = 'ghp_abcdefghijklmnop123456';\nfetch(u, { headers: { authorization: 'Bearer abc.def.ghi' } });\n",
    );
    git(w.dir, "add", ".");
    git(w.dir, "commit", "-q", "-m", "config");
    git(w.dir, "push", "-q", "-u", "origin", "feature");
    const r = await readRange(w.dir);
    assert.deepEqual(r.withheld.sort(), [".env", "config/credentials.json"]);
    const byPath = Object.fromEntries(r.files.map((f) => [f.path, f]));
    assert.deepEqual(byPath[".env"], {
      path: ".env",
      status: "withheld",
      added: 1,
      removed: 0,
    });
    assert.equal(byPath["config/credentials.json"]!.status, "withheld");
    assert.equal(byPath["app.js"]!.status, "A");
    assert.doesNotMatch(r.patch, /\.env|credentials\.json|hunter2|s3cr3t/);
    assert.match(r.patch, /ghp_\[redacted\]/);
    assert.match(r.patch, /Bearer \[redacted\]/);
    assert.doesNotMatch(r.patch, /ghp_abcdefghijklmnop123456|abc\.def\.ghi/);
  } finally {
    w.done();
  }
});

test("a patch over the gateway's cap is refused with a message to split the change", async () => {
  const w = world();
  try {
    const line = "x".repeat(99) + "\n";
    pushedFeature(
      w.dir,
      "big.txt",
      line.repeat(Math.ceil(PATCH_MAX / line.length) + 10),
    );
    await assert.rejects(
      readRange(w.dir),
      (e) =>
        e instanceof ReviewRefused &&
        e.code === "too_large" &&
        /at most 512 KB: split the change/.test(e.message),
    );
  } finally {
    w.done();
  }
});

// ---- against a gateway -----------------------------------------------------------------------

/** A gateway in open mode that keeps reviews as apps/gateway/src/workspace/reviews.ts does (revision n+1, a head twice is refused). */
async function gateway() {
  const reviews = new Map();
  const seen: Json[] = [];
  let next = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const body = raw ? JSON.parse(raw) : null;
      seen.push({
        method: req.method,
        path: url.pathname,
        as: url.searchParams.get("as"),
        query: Object.fromEntries(url.searchParams),
        body,
      });
      const json = (status: number, data: unknown) =>
        res
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(data));
      const fail = (status: number, code: string, message: string) =>
        json(status, { error: { code, message }, code, detail: message });
      const summary = (r: {
        revisions: {
          files: { added: number; removed: number }[];
          n: unknown;
          base: unknown;
          head: unknown;
        }[];
        id: unknown;
        repo: unknown;
        title: unknown;
        summary: unknown;
        author: unknown;
        author_agent: unknown;
        reviewers: unknown;
        pr_url: unknown;
        state: unknown;
      }) => {
        const last = r.revisions.at(-1)!;
        const t = last.files.reduce(
          (a, f) => ({
            added: a.added + f.added,
            removed: a.removed + f.removed,
          }),
          { added: 0, removed: 0 },
        );
        return {
          id: r.id,
          repo: r.repo,
          title: r.title,
          summary: r.summary,
          author: r.author,
          author_agent: r.author_agent,
          reviewers: r.reviewers,
          pr_url: r.pr_url ?? null,
          state: r.state,
          revision: last.n,
          base: last.base,
          head: last.head,
          files: last.files.length,
          ...t,
        };
      };
      const parts = url.pathname.split("/").filter(Boolean); // w, ws, reviews, id?, revisions?
      if (parts[0] !== "w" || parts[2] !== "reviews")
        return fail(404, "not_found", "no route");
      const as = url.searchParams.get("as");
      if (!as) return fail(401, "unauthorized", "who?");
      if (parts.length === 3 && req.method === "POST") {
        const id = `rv_${String(++next).padStart(16, "0")}`;
        const r = {
          id,
          repo: body.repo,
          title: body.title,
          summary: body.summary ?? null,
          author: as.split(".")[0],
          author_agent: as.includes(".") ? as : null,
          reviewers: body.reviewers ?? [],
          pr_url: body.pr_url,
          state: "open",
          revisions: [
            {
              n: 1,
              base: body.base,
              head: body.head,
              files: body.files,
              patch: body.patch,
            },
          ],
        };
        reviews.set(id, r);
        return json(201, summary(r));
      }
      if (parts.length === 3 && req.method === "GET")
        return json(200, {
          reviews: [...reviews.values()]
            .filter(
              (r) =>
                !url.searchParams.get("state") ||
                r.state === url.searchParams.get("state"),
            )
            .map(summary),
          more: false,
        });
      const r = reviews.get(parts[3]);
      if (!r) return fail(404, "not_found", "no such review");
      if (parts.length === 4 && req.method === "GET")
        return json(200, {
          ...summary(r),
          revisions: r.revisions.map(
            ({ patch: _patch, ...v }: { patch: unknown }) => ({
              ...v,
              added: 0,
              removed: 0,
            }),
          ),
          patch: r.revisions.at(-1).patch,
          comments: [],
        });
      if (
        parts.length === 5 &&
        parts[4] === "revisions" &&
        req.method === "POST"
      ) {
        const last = r.revisions.at(-1)!;
        if (body.head === last.head)
          return fail(
            409,
            "same_head",
            "that head is the latest revision's already",
          );
        r.revisions.push({
          n: last.n + 1,
          base: body.base ?? last.base,
          head: body.head,
          files: body.files,
          patch: body.patch,
        });
        r.state = "open";
        return json(201, summary(r));
      }
      return fail(404, "not_found", "no such review route");
    });
  });
  const { url } = await listen(server);
  return {
    url,
    reviews,
    seen,
    close: () => new Promise((r) => server.close(r)),
  };
}

test("open, then revise: revision 1, then 2 at a new pushed head against the review's own base; a head twice is refused", async () => {
  const w = world();
  const gw = await gateway();
  try {
    const head = pushedFeature(w.dir);
    const client = createClient(
      standIn({
        server: gw.url,
        workspace: "team",
        agent: "alice.pod",
        root: w.work,
        token: "",
      }),
    );
    const opened = await openReview({
      client,
      dir: repoDir(w.work, "demo"),
      repo: "demo",
      pr: "https://example.invalid/pr/1",
      reviewers: ["bob"],
    });
    assert.equal(opened.revision, 1);
    assert.equal(opened.path, `/w/team/reviews/${opened.id}`);
    assert.deepEqual(opened.withheld, []);
    const sent = gw.seen.at(-1);
    assert.deepEqual(
      [sent.method, sent.path, sent.as],
      ["POST", "/w/team/reviews", "alice.pod"],
    );
    assert.deepEqual(Object.keys(sent.body).sort(), [
      "base",
      "files",
      "head",
      "patch",
      "pr_url",
      "repo",
      "reviewers",
      "title",
    ]);
    assert.equal(
      sent.body.title,
      "adds a",
      "HEAD's subject when no title is given",
    );
    assert.deepEqual(
      [sent.body.repo, sent.body.base, sent.body.head, sent.body.reviewers],
      ["demo", "main", head, ["bob"]],
    );

    // The same head again is the gateway's to refuse; a new pushed head is revision 2, from the review's base.
    await assert.rejects(
      reviseReview({ client, id: opened.id }),
      (e: Json) => e.status === 409,
    );
    const head2 = commitFile(
      w.dir,
      "src/a.js",
      "export const a = 2;\n",
      "a is 2",
    );
    git(w.dir, "push", "-q", "origin", "feature");
    const two = await reviseReview({ client, id: opened.id });
    assert.equal(two.revision, 2);
    assert.equal(two.head, head2);
    assert.equal(gw.seen.at(-1).path, `/w/team/reviews/${opened.id}/revisions`);
    assert.deepEqual(Object.keys(gw.seen.at(-1).body).sort(), [
      "base",
      "files",
      "head",
      "patch",
    ]);
    assert.equal(gw.seen.at(-1).body.base, "main");
    commitFile(w.dir, "src/a.js", "export const a = 3;\n", "a is 3");
    git(w.dir, "push", "-q", "origin", "feature");
    assert.equal(
      (await reviseReview({ client, id: opened.id, repo: "demo" })).revision,
      3,
    );
    await assert.rejects(
      reviseReview({ client, id: opened.id, repo: "other" }),
      (e: NodeJS.ErrnoException) => e.code === "other_repo",
    );

    const shown = await showReview({ client, id: opened.id });
    assert.deepEqual(
      shown.revisions!.map((v) => v.n),
      [1, 2, 3],
    );
    assert.equal((await listReviews({ client, state: "open" })).length, 1);
    assert.deepEqual(
      (await listReviews({ client, mine: true })).map((r) => r.id),
      [opened.id],
    );
    const bob = createClient(
      standIn({
        server: gw.url,
        workspace: "team",
        agent: "bob.pod",
        root: w.work,
        token: "",
      }),
    );
    assert.deepEqual(await listReviews({ client: bob, mine: true }), []);
  } finally {
    await gw.close();
    w.done();
  }
});

test("the CLI: board review parses its verbs, and opens and lists through the gateway", async () => {
  // The words after `board`, read by the verb table (src/commands/table.ts), strict.
  const review = (...words: string[]) => parseBoardArgs(["review", ...words]);
  const open = review(
    "open",
    "--repo",
    "demo",
    "--base=develop",
    "--title",
    "t",
    "--pr",
    "https://x.invalid/1",
    "--reviewer",
    "@bob",
    "--reviewer",
    "carol",
    "--json",
  );
  assert.equal(open.verb, "board review open");
  assert.deepEqual(
    [
      open.own.repo,
      open.own.base,
      open.own.title,
      open.own.pr,
      open.own.reviewer,
      open.own.json,
    ],
    ["demo", "develop", "t", "https://x.invalid/1", ["@bob", "carol"], true],
  );
  assert.deepEqual(review("revise", "rv_1", "--repo", "demo").positionals, [
    "rv_1",
  ]);
  const list = review("list", "--state", "open", "--mine", "--needs-me").own;
  assert.deepEqual(
    [list.state, list.mine, list["needs-me"]],
    ["open", true, true],
  );
  assert.equal(review("show", "rv_2", "--json").own.json, true);
  // Our options before the verb are read too; a board option after it as well.
  assert.equal(
    parseBoardArgs(["--board", "ops", "review", "list"]).own.board,
    "ops",
  );
  for (const [bad, why] of [
    [[], /hq board review needs a verb/],
    [["frob"], /unknown verb: board review frob/],
    [["open"], /needs --repo/],
    [["open", "--repo"], /--repo needs a value/],
    [["open", "--repo", "d", "--state", "open"], /unknown option --state/],
    [["revise"], /needs <id>/],
    [["show", "a", "b"], /at most 1 argument/],
    [["list", "extra"], /takes no argument, not `extra`/],
    [["list", "--json=yes"], /--json takes no value/],
  ] as [string[], RegExp][]) {
    assert.throws(() => review(...bad), why!, bad.join(" "));
  }

  const w = world();
  const gw = await gateway();
  const run = (args: string[], env = {}) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve) => {
        const c = spawn(process.execPath, [bin, ...args], {
          cwd: w.work,
          env: {
            ...GIT_ENV,
            GATEWAY_SERVER: gw.url,
            GATEWAY_WORKSPACE: "team",
            GATEWAY_AGENT: "alice.pod",
            GATEWAY_ROOT: w.work,
            GATEWAY_CONFIG_DIR: path.join(w.root, "cfg"),
            GATEWAY_TOKEN: "",
            ...env,
          },
        });
        let stdout = "";
        let stderr = "";
        c.stdout.on("data", (d) => (stdout += d));
        c.stderr.on("data", (d) => (stderr += d));
        c.on("close", (code) => resolve({ code, stdout, stderr }));
      },
    );
  try {
    pushedFeature(w.dir);
    let r = await run([
      "board",
      "review",
      "open",
      "--repo",
      "demo",
      "--title",
      "first",
      "--summary",
      "Big orders ship free.",
      "--json",
    ]);
    assert.equal(r.code, 0, r.stderr);
    const opened = JSON.parse(r.stdout);
    assert.equal(opened.title, "first");
    assert.equal(opened.path, `/w/team/reviews/${opened.id}`);
    r = await run(["board", "review", "list"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(
      r.stdout,
      new RegExp(`^${opened.id}  open {13}  demo  r1  \\+1 -0  first\\n$`),
    );
    r = await run(["board", "review", "show", opened.id]);
    assert.match(r.stdout, /\n {2}Big orders ship free\.\n/);
    assert.match(r.stdout, /revision 1: main\.\.[0-9a-f]{10}, 1 file\(s\)/);
    // Refused here (exit 1, nothing sent), a conflict there (exit 3), a bad line (exit 2).
    const before = gw.seen.length;
    writeFileSync(path.join(w.dir, "README.md"), "dirty\n");
    r = await run(["board", "review", "revise", opened.id]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /uncommitted changes/);
    git(w.dir, "checkout", "--", "README.md");
    r = await run(["board", "review", "revise", opened.id]);
    assert.equal(r.code, 3, r.stderr);
    assert.match(r.stderr, /that head is the latest revision's already/);
    assert.equal(
      gw.seen.filter((s: Json) => s.method === "POST").length -
        gw.seen.slice(0, before).filter((s: Json) => s.method === "POST")
          .length,
      1,
      "the dirty revise sent nothing",
    );
    r = await run(["board", "review", "open"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /needs --repo/);
    assert.match(r.stderr, /usage: hq board review open/);
  } finally {
    await gw.close();
    w.done();
  }
});

test("the pod's verbs are `pod <verb>` only: the top-level names are gone, and each verb reads its own options", () => {
  const run = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [bin, ...args, "--server", "http://127.0.0.1:1"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  const fails = (...args: string[]) => {
    try {
      run(...args);
      return null;
    } catch (error) {
      const e = error as { status: number; stderr: unknown };
      return { code: e.status, stderr: String(e.stderr) };
    }
  };
  let r = fails("pod", "add", "only");
  assert.equal(r!.code, 2);
  assert.match(
    r!.stderr,
    /^error: hq pod add needs <name> <url> \[branch\]\n\nusage: hq pod add/,
  );
  for (const old of [
    "add",
    "rm",
    "json",
    "sync",
    "publish",
    "peers",
    "events",
    "leave",
    "status",
    "tokens",
    "revoke",
    "status-clear",
  ]) {
    r = fails(old, "x");
    assert.equal(r?.code, 2, old);
    assert.match(r.stderr, new RegExp(`^error: unknown verb: ${old}\n`), old);
  }
  for (const old of ["json", "rm"])
    assert.match(
      fails("pod", old)!.stderr,
      new RegExp(`unknown verb: pod ${old}`),
    );
  r = fails("pod", "nope");
  assert.equal(r!.code, 2);
  assert.match(r!.stderr, /unknown verb: pod nope/);
  assert.match(
    fails("pod")!.stderr,
    /hq pod needs a verb: status\|peers\|add\|remove\|sync\|publish\|events\|leave/,
  );
  // An option another verb takes is not this verb's.
  assert.match(
    fails("pod", "status", "--once")!.stderr,
    /^error: unknown option --once\n\nusage: hq pod status/,
  );
  // The usage leads with the board, and lists the pod's verbs under pod.
  const help = execFileSync(process.execPath, [bin, "help"], {
    encoding: "utf8",
  });
  const at = ["BOARD", "IDENTITY", "HOOKS", "AGENTS", "POD", "OTHER"].map((h) =>
    help.indexOf(`\n${h}`),
  );
  assert.ok(
    at.every((i, n) => i > 0 && (n === 0 || i > at[n - 1]!)),
    help,
  );
  for (const v of [
    "status",
    "add",
    "remove",
    "sync",
    "publish",
    "peers",
    "events",
    "leave",
  ])
    assert.match(help, new RegExp(`hq pod ${v}\\b`), v);
  assert.match(help, /hq board review open \[--board NAME\] --repo NAME/);
});
