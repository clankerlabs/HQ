// Reviews from a pod: a PUSHED range of one repository, opened on the workspace's gateway for the
// people on the board to read, comment on and decide on (docs/board.md, "Reviews";
// the server side is apps/gateway/src/reviews.js).
//
//   openReview    `git diff <base>...HEAD` of a checkout, as revision 1 of a new review
//   reviseReview  the same range at a new head, as the next revision of a review
//   listReviews, showReview
//
// What is reviewed is committed and pushed, so it is stable: a tree with uncommitted changes in
// tracked files is refused, and so is a HEAD that no remote branch contains. A secret-looking path
// is listed with the status `withheld` and its counts, and has no hunk in the patch; credential-shaped
// text in the patch is redacted (./diff-safety.mjs). A patch over the gateway's cap is refused here,
// with a message saying to split the change, rather than sent and refused there.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isSecretPath, redactText } from "./diff-safety.mjs";
import { isAgentIdentity, seg } from "./client.mjs";

const execFileP = promisify(execFile);

/** The gateway's bounds (apps/gateway/src/reviews.js REVIEW_MAX): a patch in bytes, and files in one revision. */
export const PATCH_MAX = 512 * 1024;
export const FILES_MAX = 2000;
const TITLE_MAX = 300;

/** A review this side will not send, with the reason a person or an agent acts on. */
export class ReviewRefused extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---- git -------------------------------------------------------------------------------------

// Settings of the developer's own git config that would change what a patch looks like (prefixes, a
// relative diff, an external or text-converting diff driver, colour) are overridden on the command line.
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative"];

async function git(dir, args, { maxBuffer = 64 * 1024 * 1024 } = {}) {
  try {
    const { stdout } = await execFileP("git", ["-c", "core.quotePath=false", ...args], {
      cwd: dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      maxBuffer,
      encoding: "utf8",
    });
    return stdout;
  } catch (e) {
    const err = new Error(String(e.stderr || e.message || "").trim());
    err.code = e.code;
    throw err;
  }
}
const tryGit = (dir, args) => git(dir, args).catch(() => null);
const short = (sha) => String(sha).slice(0, 10);

/** The checkout of `repo` under `root`: `<root>/<repo>`, else `root` itself when it is that repository's checkout. */
export function repoDir(root, repo) {
  const inRoot = path.join(root, repo);
  if (existsSync(inRoot)) return inRoot;
  if (path.basename(path.resolve(root)) === repo && existsSync(path.join(root, ".git"))) return root;
  return inRoot;
}

/** The base a range starts from when none is named: the remote's default branch (origin/HEAD), else `main`. */
export async function defaultBase(dir) {
  const sym = (await tryGit(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]))?.trim();
  return sym ? sym.replace(/^origin\//, "") : "main";
}

/** A base as a commit: the remote's branch of that name first (what was pushed), else the name as git reads it. */
async function resolveBase(dir, base) {
  const candidates = /^(origin\/|refs\/)/.test(base) ? [base] : [`refs/remotes/origin/${base}`, base];
  for (const c of candidates) {
    const sha = (await tryGit(dir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${c}^{commit}`]))?.trim();
    if (sha) return sha;
  }
  throw new ReviewRefused("no_base", `no base ${base} in this checkout (neither origin/${base} nor ${base}): fetch it, or name another with --base`);
}

/**
 * The pushed range `<base>...HEAD` of the checkout at `dir`:
 * `{base, base_sha, merge_base, head, patch, files: [{path, status, added, removed}], withheld: [path]}`.
 * Refuses (ReviewRefused) a dirty tree, an unpushed head, an unknown base, an empty range and one over the caps.
 */
export async function readRange(dir, { base } = {}) {
  const top = (await tryGit(dir, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!top) throw new ReviewRefused("no_checkout", `${dir} is not a git checkout`);
  const dirty = await tryGit(top, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty === null) throw new ReviewRefused("no_checkout", `git could not read the checkout at ${top}`);
  if (dirty.trim()) {
    const n = dirty.trim().split("\n").length;
    throw new ReviewRefused("dirty", `the work tree has uncommitted changes in ${n} tracked file(s): commit and push them first, a review is of a pushed range`);
  }
  const head = (await tryGit(top, ["rev-parse", "--verify", "HEAD"]))?.trim();
  if (!head) throw new ReviewRefused("no_head", "this checkout has no commit yet");
  const remote = await tryGit(top, ["branch", "-r", "--contains", head]);
  if (!remote?.trim()) throw new ReviewRefused("unpushed", `HEAD (${short(head)}) is on no remote branch: push it first (git push), then open the review`);
  const name = base || (await defaultBase(top));
  const baseSha = await resolveBase(top, name);
  const mergeBase = (await tryGit(top, ["merge-base", baseSha, head]))?.trim();
  if (!mergeBase) throw new ReviewRefused("no_history", `${name} and HEAD share no history`);

  // The files, by exact name (-z): their status and their counts (a binary file counts 0).
  const statusOut = await git(top, ["diff", "--name-status", "-z", ...DIFF_FLAGS, mergeBase, head]);
  const st = statusOut.split("\0");
  const status = new Map();
  for (let i = 0; i + 1 < st.length; i += 2) if (st[i]) status.set(st[i + 1], st[i][0]);
  const numOut = await git(top, ["diff", "--numstat", "-z", ...DIFF_FLAGS, mergeBase, head]);
  const counts = new Map();
  for (const rec of numOut.split("\0")) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(rec);
    if (m) counts.set(m[3], { added: Number(m[1]) || 0, removed: Number(m[2]) || 0 });
  }
  const withheld = [];
  const files = [...status].map(([p, s]) => {
    const secret = isSecretPath(p);
    if (secret) withheld.push(p);
    return { path: p, status: secret ? "withheld" : s, ...(counts.get(p) ?? { added: 0, removed: 0 }) };
  });
  if (!files.length) throw new ReviewRefused("empty", `HEAD (${short(head)}) changes nothing against ${name}: there is nothing to review`);
  if (files.length > FILES_MAX) throw new ReviewRefused("too_many", `the change touches ${files.length} files; a review shows at most ${FILES_MAX}: split it into smaller reviews`);

  // The patch, without the withheld files (each excluded by its literal name), and redacted.
  const exclude = withheld.map((p) => `:(exclude,literal)${p}`);
  const raw = await git(top, ["diff", ...DIFF_FLAGS, "--src-prefix=a/", "--dst-prefix=b/", mergeBase, head, "--", ".", ...exclude]);
  const patch = redactText(raw);
  const size = Buffer.byteLength(patch);
  if (size > PATCH_MAX) {
    throw new ReviewRefused("too_large", `the patch is ${Math.ceil(size / 1024)} KB; a review holds at most ${PATCH_MAX / 1024} KB: split the change into smaller reviews`);
  }
  return { base: name, base_sha: baseSha, merge_base: mergeBase, head, patch, files, withheld };
}

// ---- the gateway -------------------------------------------------------------------------------

// On an open server the caller is who it says (`?as=`); with a token the token says (src/index.js actingAs).
async function as(client) {
  return client.options.token ? "" : `?as=${encodeURIComponent(await client.agentId())}`;
}
const pathOf = (client, id) => `/w/${encodeURIComponent(client.options.workspace)}/reviews/${seg(id)}`;
// What a review call answers: the gateway's summary, and where the review is.
const answer = (client, r, range) => ({ ...r, path: pathOf(client, r.id), ...(range ? { withheld: range.withheld } : {}) });

/** The subject of HEAD's commit: a review's title when none is given. */
async function headSubject(dir) {
  return ((await tryGit(dir, ["log", "-1", "--format=%s"])) ?? "").trim().slice(0, TITLE_MAX);
}

/**
 * Opens a review of `<base>...HEAD` of the checkout at `dir` (repository `repo` of the workspace): revision 1.
 * Resolves to the gateway's summary of it with `path` (its address) and `withheld`.
 */
export async function openReview({ client, dir, repo, base, title, pr, reviewers = [] }) {
  if (!repo) throw new ReviewRefused("no_repo", "name the repository: --repo <name>");
  const range = await readRange(dir, { base });
  const body = {
    repo,
    title: title || (await headSubject(dir)) || `${repo} ${range.base}..${short(range.head)}`,
    base: range.base,
    head: range.head,
    patch: range.patch,
    files: range.files,
    ...(pr ? { pr_url: pr } : {}),
    ...(reviewers.length ? { reviewers } : {}),
  };
  return answer(client, await client.call("POST", `/reviews${await as(client)}`, body), range);
}

/**
 * The next revision of review `id`: the range at the checkout's HEAD. The base is the review's own
 * (its latest revision's) unless `base` names another; `repo` defaults to the review's and, given, must be it.
 */
export async function reviseReview({ client, dir, root, id, repo, base }) {
  const current = await showReview({ client, id });
  if (repo && repo !== current.repo) throw new ReviewRefused("other_repo", `review ${id} is of ${current.repo}, not ${repo}`);
  const where = dir || repoDir(root ?? client.options.root, current.repo);
  const range = await readRange(where, { base: base || current.base || undefined });
  const body = { base: range.base, head: range.head, patch: range.patch, files: range.files };
  return answer(client, await client.call("POST", `/reviews/${seg(id)}/revisions${await as(client)}`, body), range);
}

/** The workspace's reviews, newest change first. `needsMe`: the ones waiting on the caller; `mine`: the ones the caller opened. */
export async function listReviews({ client, state, needsMe = false, mine = false }) {
  const q = new URLSearchParams();
  if (!client.options.token) q.set("as", await client.agentId());
  if (state) q.set("state", state);
  if (needsMe) q.set("needs", "me");
  const qs = q.toString();
  let { reviews } = await client.call("GET", `/reviews${qs ? `?${qs}` : ""}`);
  if (mine) {
    const me = String(await client.identity());
    reviews = isAgentIdentity(me) ? reviews.filter((r) => r.author_agent === me) : reviews.filter((r) => String(r.author).toLowerCase() === me.toLowerCase());
  }
  return reviews.map((r) => answer(client, r));
}

/** One review: its revisions, the latest patch and every comment. */
export async function showReview({ client, id }) {
  return answer(client, await client.call("GET", `/reviews/${seg(id)}${await as(client)}`));
}

// ---- the command line (`coordinator board review ...`, src/board-cli.mjs) ------------------------

export const REVIEW_USAGE = `usage: coordinator board review open --repo <name> [--base <ref>] [--title <t>] [--pr <url>] [--reviewer <login>]... [--json]
       coordinator board review revise <id> [--repo <name>] [--base <ref>] [--json]
       coordinator board review list [--state open|changes_requested|approved|closed|all] [--mine] [--needs-me] [--json]
       coordinator board review show <id> [--json]`;

const VALUED = new Set(["repo", "base", "title", "pr", "reviewer", "state"]);
const FLAGS = new Set(["json", "mine", "needs-me"]);
const ALLOWED = {
  open: ["repo", "base", "title", "pr", "reviewer", "json"],
  revise: ["repo", "base", "json"],
  list: ["state", "mine", "needs-me", "json"],
  show: ["json"],
};

/** `review <sub> [id] [--flags]` -> `{sub, id, repo, base, title, pr, reviewers, state, mine, needsMe, json}`; throws on a bad line. */
export function parseReviewArgs(args) {
  const [sub, ...rest] = args;
  if (!sub || !ALLOWED[sub]) throw new Error(sub ? `unknown review verb: ${sub}` : "review needs a verb");
  const out = { sub, id: "", repo: "", base: "", title: "", pr: "", reviewers: [], state: "", mine: false, needsMe: false, json: false };
  const ids = [];
  for (let i = 0; i < rest.length; i++) {
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(rest[i]);
    if (!m) {
      ids.push(rest[i]);
      continue;
    }
    const [, k, inline] = m;
    if (!ALLOWED[sub].includes(k)) throw new Error(`review ${sub} takes no --${k}`);
    if (FLAGS.has(k)) {
      if (inline !== undefined) throw new Error(`--${k} takes no value`);
      out[k === "needs-me" ? "needsMe" : k] = true;
      continue;
    }
    if (!VALUED.has(k)) throw new Error(`unknown option --${k}`);
    const v = inline !== undefined ? inline : rest[++i];
    if (v === undefined || v === "") throw new Error(`--${k} needs a value`);
    if (k === "reviewer") out.reviewers.push(v.replace(/^@/, ""));
    else out[k === "pr" ? "pr" : k] = v;
  }
  const wantsId = sub === "revise" || sub === "show";
  if (wantsId && ids.length !== 1) throw new Error(`review ${sub} takes one review id`);
  if (!wantsId && ids.length) throw new Error(`review ${sub} takes no ${ids[0]}`);
  if (wantsId) out.id = ids[0];
  if (sub === "open" && !out.repo) throw new Error("review open needs --repo <name>");
  return out;
}

// Text from the server, fit for a terminal: no control characters but newline.
const clean = (v) => String(v ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
const one = (v) => clean(v).replace(/\n/g, " ");

function line(r) {
  return `${r.id}  ${String(r.state).padEnd(17)}  ${one(r.repo)}  r${r.revision}  +${r.added} -${r.removed}  ${one(r.title)}${r.needs_me ? "  (needs you)" : ""}`;
}

function described(r, verb) {
  const out = [`${verb} ${r.id} (revision ${r.revision}): ${one(r.repo)} ${one(r.base)}..${short(r.head)}, ${r.files} file(s), +${r.added} -${r.removed}`, `  ${r.path}`];
  for (const p of r.withheld ?? []) out.push(`  withheld (secret-looking path, no patch): ${one(p)}`);
  return out.join("\n");
}

function shown(r) {
  const out = [`${r.id}  ${r.state}  ${one(r.repo)}: ${one(r.title)}`, `  by ${one(r.author_agent || r.author)}${r.reviewers?.length ? `, asks ${r.reviewers.map(one).join(", ")}` : ""}${r.pr_url ? `, ${one(r.pr_url)}` : ""}`, `  ${r.path}`];
  for (const v of r.revisions ?? []) out.push(`  revision ${v.n}: ${one(v.base)}..${short(v.head)}, ${v.files.length} file(s), +${v.added} -${v.removed}`);
  const last = r.revisions?.[r.revisions.length - 1];
  for (const f of last?.files ?? []) out.push(`    ${String(f.status).padEnd(8)} +${f.added} -${f.removed}  ${one(f.path)}`);
  const open = (r.comments ?? []).filter((c) => !c.resolved);
  out.push(`  ${r.comments?.length ?? 0} comment(s), ${open.length} unresolved`);
  for (const c of open) out.push(`    r${c.revision} ${one(c.path)}:${c.line} (${c.side}) ${one(c.author)}: ${one(c.body)}`);
  return out.join("\n");
}

/** Runs `review ...` (the words after `board`). Resolves to the exit code. */
export async function runReview(args, { client, root, stdout = process.stdout, stderr = process.stderr }) {
  let a;
  try {
    a = parseReviewArgs(args);
  } catch (e) {
    stderr.write(`[gateway] error: ${e.message}\n${REVIEW_USAGE}\n`);
    return 2;
  }
  const print = (v, human) => stdout.write(`${a.json ? JSON.stringify(v) : human(v)}\n`);
  try {
    if (a.sub === "open") {
      print(await openReview({ client, dir: repoDir(root, a.repo), repo: a.repo, base: a.base, title: a.title, pr: a.pr, reviewers: a.reviewers }), (r) => described(r, "opened"));
    } else if (a.sub === "revise") {
      print(await reviseReview({ client, root, id: a.id, repo: a.repo, base: a.base, dir: a.repo ? repoDir(root, a.repo) : undefined }), (r) => described(r, "revised"));
    } else if (a.sub === "list") {
      const list = await listReviews({ client, state: a.state, needsMe: a.needsMe, mine: a.mine });
      for (const r of list) print(r, line);
    } else {
      print(await showReview({ client, id: a.id }), shown);
    }
    return 0;
  } catch (e) {
    if (e instanceof ReviewRefused) {
      stderr.write(`[gateway] error: ${e.message}\n`);
      return 1;
    }
    const why = e?.data?.error?.message ?? e?.data?.detail ?? (typeof e?.data === "string" ? e.data : null) ?? e.message;
    stderr.write(`[gateway] error: ${clean(why)}\n`);
    return e?.status === 409 ? 3 : 1;
  }
}
