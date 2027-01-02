// Reviews from a pod: a PUSHED range of one repository, opened on the workspace's gateway for the
// people on the board to read, comment on and decide on (docs/board.md, "Reviews";
// the server side is apps/gateway/src/workspace/reviews.ts).
//
//   openReview    `git diff <base>...HEAD` of a checkout, as revision 1 of a new review
//   reviseReview  the same range at a new head, as the next revision of a review
//   listReviews, showReview
//
// What is reviewed is committed and pushed, so it is stable: a tree with uncommitted changes in
// tracked files is refused, and so is a HEAD that no remote branch contains. A secret-looking path
// is listed with the status `withheld` and its counts, and has no hunk in the patch; credential-shaped
// text in the patch is redacted (./diff-safety.ts). A patch over the gateway's cap is refused here,
// with a message saying to split the change, rather than sent and refused there.
import { existsSync } from "node:fs";
import path from "node:path";
import { isSecretPath, redactText } from "./diff-safety.ts";
import type { Client } from "../client/client.ts";
import { messageOf, statusOf } from "../client/errors.ts";
import { gitRaw, shortSha, tryGit } from "../repositories/git.ts";
import { GatewayError, pathSegment } from "../client/http.ts";
import { isAgentIdentity } from "../client/identity.ts";
import { stripControls } from "../agent/status-osc.ts";
import { textOption, textOptions, type Values } from "../commands/table.ts";
import type { Review, ReviewFile, ReviewSummary } from "../client/wire.ts";

/** The gateway's bounds (apps/gateway/src/workspace/reviews.ts REVIEW_MAX): a patch in bytes, and files in one revision. */
export const PATCH_MAX = 512 * 1024;
export const FILES_MAX = 2000;
const TITLE_MAX = 300;

/** A review this side will not send, with the reason a person or an agent acts on. */
export class ReviewRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// ---- git -------------------------------------------------------------------------------------

// Settings of the developer's own git config that would change what a patch looks like (prefixes, a
// relative diff, an external or text-converting diff driver, colour) are overridden on the command line.
const DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--no-relative",
];

/** The checkout of `repo` under `root`: `<root>/<repo>`, else `root` itself when it is that repository's checkout. */
export function repoDir(root: string, repo: string): string {
  const inRoot = path.join(root, repo);
  if (existsSync(inRoot)) return inRoot;
  if (
    path.basename(path.resolve(root)) === repo &&
    existsSync(path.join(root, ".git"))
  )
    return root;
  return inRoot;
}

/** The base a range starts from when none is named: the remote's default branch (origin/HEAD), else `main`. */
export async function defaultBase(dir: string): Promise<string> {
  const branch = await tryGit(
    dir,
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD",
  );
  return branch?.replace(/^origin\//, "") || "main";
}

/** A base as a commit: the remote's branch of that name first (what was pushed), else the name as git reads it. */
async function resolveBase(dir: string, base: string): Promise<string> {
  const candidates = /^(origin\/|refs\/)/.test(base)
    ? [base]
    : [`refs/remotes/origin/${base}`, base];
  for (const c of candidates) {
    const sha = await tryGit(
      dir,
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${c}^{commit}`,
    );
    if (sha) return sha;
  }
  throw new ReviewRefused(
    "no_base",
    `no base ${base} in this checkout (neither origin/${base} nor ${base}): fetch it, or name another with --base`,
  );
}

interface Range {
  base: string;
  base_sha: string;
  merge_base: string;
  head: string;
  patch: string;
  files: ReviewFile[];
  /** The paths whose text is left out of the patch. */
  withheld: string[];
}

/**
 * The pushed range `<base>...HEAD` of the checkout at `dir`.
 * Refuses (ReviewRefused) a dirty tree, an unpushed head, an unknown base, an empty range and one over the caps.
 */
export async function readRange(
  dir: string,
  { base }: { base?: string } = {},
): Promise<Range> {
  const top = await tryGit(dir, "rev-parse", "--show-toplevel");
  if (!top)
    throw new ReviewRefused("no_checkout", `${dir} is not a git checkout`);
  const dirty = await tryGit(
    top,
    "status",
    "--porcelain",
    "--untracked-files=no",
  );
  if (dirty === null)
    throw new ReviewRefused(
      "no_checkout",
      `git could not read the checkout at ${top}`,
    );
  if (dirty) {
    const n = dirty.split("\n").length;
    throw new ReviewRefused(
      "dirty",
      `the work tree has uncommitted changes in ${n} tracked file(s): commit and push them first, a review is of a pushed range`,
    );
  }
  const head = await tryGit(top, "rev-parse", "--verify", "HEAD");
  if (!head)
    throw new ReviewRefused("no_head", "this checkout has no commit yet");
  const remote = await tryGit(top, "branch", "-r", "--contains", head);
  if (!remote)
    throw new ReviewRefused(
      "unpushed",
      `HEAD (${shortSha(head)}) is on no remote branch: push it first (git push), then open the review`,
    );
  const name = base || (await defaultBase(top));
  const baseSha = await resolveBase(top, name);
  const mergeBase = await tryGit(top, "merge-base", baseSha, head);
  if (!mergeBase)
    throw new ReviewRefused("no_history", `${name} and HEAD share no history`);

  // The files, by exact name (-z): their status and their counts (a binary file counts 0).
  const statusOut = await gitRaw(
    top,
    "diff",
    "--name-status",
    "-z",
    ...DIFF_FLAGS,
    mergeBase,
    head,
  );
  const st = statusOut.split("\0");
  const status = new Map<string, string>();
  for (let i = 0; i + 1 < st.length; i += 2)
    if (st[i]) status.set(st[i + 1]!, st[i]![0]!);
  const numOut = await gitRaw(
    top,
    "diff",
    "--numstat",
    "-z",
    ...DIFF_FLAGS,
    mergeBase,
    head,
  );
  const counts = new Map<string, { added: number; removed: number }>();
  for (const rec of numOut.split("\0")) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(rec);
    if (m)
      counts.set(m[3]!, {
        added: Number(m[1]) || 0,
        removed: Number(m[2]) || 0,
      });
  }
  const withheld: string[] = [];
  const files = [...status].map(([p, s]) => {
    const secret = isSecretPath(p);
    if (secret) withheld.push(p);
    return {
      path: p,
      status: secret ? "withheld" : s,
      ...(counts.get(p) ?? { added: 0, removed: 0 }),
    };
  });
  if (!files.length)
    throw new ReviewRefused(
      "empty",
      `HEAD (${shortSha(head)}) changes nothing against ${name}: there is nothing to review`,
    );
  if (files.length > FILES_MAX)
    throw new ReviewRefused(
      "too_many",
      `the change touches ${files.length} files; a review shows at most ${FILES_MAX}: split it into smaller reviews`,
    );

  // The patch, without the withheld files (each excluded by its literal name), and redacted.
  const exclude = withheld.map((p) => `:(exclude,literal)${p}`);
  const raw = await gitRaw(
    top,
    "diff",
    ...DIFF_FLAGS,
    "--src-prefix=a/",
    "--dst-prefix=b/",
    mergeBase,
    head,
    "--",
    ".",
    ...exclude,
  );
  const patch = redactText(raw);
  const size = Buffer.byteLength(patch);
  if (size > PATCH_MAX) {
    throw new ReviewRefused(
      "too_large",
      `the patch is ${Math.ceil(size / 1024)} KB; a review holds at most ${PATCH_MAX / 1024} KB: split the change into smaller reviews`,
    );
  }
  return {
    base: name,
    base_sha: baseSha,
    merge_base: mergeBase,
    head,
    patch,
    files,
    withheld,
  };
}

// ---- the gateway -------------------------------------------------------------------------------

// On an open server the caller is who it says (`?as=`); with a token the token says (apps/gateway/src/workspace/host.ts actorOf).
async function as(client: Client): Promise<string> {
  return client.options.token
    ? ""
    : `?as=${encodeURIComponent(await client.agentId())}`;
}
const pathOf = (client: Client, id: string) =>
  `/w/${encodeURIComponent(client.options.workspace)}/reviews/${pathSegment(id)}`;
// What a review call answers: the gateway's summary, and where the review is.
type Answered<T> = T & { path: string; withheld?: string[] };
const answer = <T extends ReviewSummary>(
  client: Client,
  r: T,
  range?: Range,
): Answered<T> => ({
  ...r,
  path: pathOf(client, r.id),
  ...(range ? { withheld: range.withheld } : {}),
});

/** The subject of HEAD's commit: a review's title when none is given. */
async function headSubject(dir: string): Promise<string> {
  return ((await tryGit(dir, "log", "-1", "--format=%s")) ?? "")
    .trim()
    .slice(0, TITLE_MAX);
}

/**
 * Opens a review of `<base>...HEAD` of the checkout at `dir` (repository `repo` of the workspace): revision 1.
 * `askedIn` is the conversation it was asked for in: the root message of a thread in the agent's own channel.
 * Resolves to the gateway's summary of it with `path` (its address) and `withheld`.
 */
export async function openReview({
  client,
  dir,
  repo,
  base,
  title,
  summary,
  pr,
  reviewers = [],
  askedIn,
}: {
  client: Client;
  dir: string;
  repo: string;
  base?: string;
  title?: string;
  summary?: string;
  pr?: string;
  reviewers?: string[];
  askedIn?: string;
}): Promise<Answered<ReviewSummary>> {
  if (!repo)
    throw new ReviewRefused("no_repo", "name the repository: --repo <name>");
  const range = await readRange(dir, { base });
  const body = {
    repo,
    title:
      title ||
      (await headSubject(dir)) ||
      `${repo} ${range.base}..${shortSha(range.head)}`,
    base: range.base,
    head: range.head,
    patch: range.patch,
    files: range.files,
    ...(summary ? { summary } : {}),
    ...(pr ? { pr_url: pr } : {}),
    ...(reviewers.length ? { reviewers } : {}),
    ...(askedIn ? { asked_in: askedIn } : {}),
  };
  return answer(
    client,
    await client.call<ReviewSummary>(
      "POST",
      `/reviews${await as(client)}`,
      body,
    ),
    range,
  );
}

/**
 * The next revision of review `id`: the range at the checkout's HEAD. The base is the review's own
 * (its latest revision's) unless `base` names another; `repo` defaults to the review's and, given, must be it.
 */
export async function reviseReview({
  client,
  dir,
  root,
  id,
  repo,
  base,
  summary,
}: {
  client: Client;
  dir?: string;
  root?: string;
  id: string;
  repo?: string;
  base?: string;
  summary?: string;
}): Promise<Answered<ReviewSummary>> {
  const current = await showReview({ client, id });
  if (repo && repo !== current.repo)
    throw new ReviewRefused(
      "other_repo",
      `review ${id} is of ${current.repo}, not ${repo}`,
    );
  const where = dir || repoDir(root ?? client.options.root, current.repo);
  const range = await readRange(where, {
    base: base || current.base || undefined,
  });
  const body = {
    base: range.base,
    head: range.head,
    patch: range.patch,
    files: range.files,
    ...(summary ? { summary } : {}),
  };
  return answer(
    client,
    await client.call<ReviewSummary>(
      "POST",
      `/reviews/${pathSegment(id)}/revisions${await as(client)}`,
      body,
    ),
    range,
  );
}

/** The workspace's reviews, newest change first. `needsMe`: the ones waiting on the caller; `mine`: the ones the caller opened. */
export async function listReviews({
  client,
  state,
  needsMe = false,
  mine = false,
}: {
  client: Client;
  state?: string;
  needsMe?: boolean;
  mine?: boolean;
}): Promise<Answered<ReviewSummary>[]> {
  const q = new URLSearchParams();
  if (!client.options.token) q.set("as", await client.agentId());
  if (state) q.set("state", state);
  if (needsMe) q.set("needs", "me");
  const qs = q.toString();
  let { reviews } = await client.call<{ reviews: ReviewSummary[] }>(
    "GET",
    `/reviews${qs ? `?${qs}` : ""}`,
  );
  if (mine) {
    const me = await client.identity();
    reviews = isAgentIdentity(me)
      ? reviews.filter((r) => r.author_agent === me)
      : reviews.filter((r) => r.author.toLowerCase() === me.toLowerCase());
  }
  return reviews.map((r) => answer(client, r));
}

/** One review: its revisions, the latest patch and every comment. */
export async function showReview({
  client,
  id,
}: {
  client: Client;
  id: string;
}): Promise<Answered<Review>> {
  return answer(
    client,
    await client.call<Review>(
      "GET",
      `/reviews/${pathSegment(id)}${await as(client)}`,
    ),
  );
}

// ---- the command line (`hq board review ...`, src/commands/board.ts; its options: src/commands/table.ts) -------

// Text from the server, fit for one line of a terminal.
const one = (v: string) => stripControls(v);

function line(r: ReviewSummary): string {
  return `${r.id}  ${r.state.padEnd(17)}  ${one(r.repo)}  r${r.revision}  +${r.added} -${r.removed}  ${one(r.title)}${r.needs_me ? "  (needs you)" : ""}`;
}

function described(r: Answered<ReviewSummary>, verb: string): string {
  const out = [
    `${verb} ${r.id} (revision ${r.revision}): ${one(r.repo)} ${one(r.base)}..${shortSha(r.head)}, ${r.files} file(s), +${r.added} -${r.removed}`,
    `  ${r.path}`,
  ];
  for (const p of r.withheld ?? [])
    out.push(`  withheld (secret-looking path, no patch): ${one(p)}`);
  return out.join("\n");
}

function shown(r: Answered<Review>): string {
  const out = [
    `${r.id}  ${r.state}  ${one(r.repo)}: ${one(r.title)}`,
    `  by ${one(r.author_agent || r.author)}${r.reviewers?.length ? `, asks ${r.reviewers.map(one).join(", ")}` : ""}${r.pr_url ? `, ${one(r.pr_url)}` : ""}`,
    `  ${r.path}`,
  ];
  if (r.summary) out.push(`  ${one(r.summary)}`);
  for (const d of r.decisions ?? [])
    out.push(
      `  ${one(d.login)}: ${d.decision.replace("_", " ")}${d.note ? `: ${one(d.note)}` : ""}`,
    );
  for (const v of r.revisions ?? [])
    out.push(
      `  revision ${v.n}: ${one(v.base)}..${shortSha(v.head)}, ${v.files.length} file(s), +${v.added} -${v.removed}`,
    );
  const last = r.revisions?.at(-1);
  for (const f of last?.files ?? [])
    out.push(
      `    ${f.status.padEnd(8)} +${f.added} -${f.removed}  ${one(f.path)}`,
    );
  const open = (r.comments ?? []).filter((c) => !c.resolved);
  out.push(
    `  ${r.comments?.length ?? 0} comment(s), ${open.length} unresolved`,
  );
  for (const c of open)
    out.push(
      `    r${c.revision} ${one(c.path)}:${c.line} (${c.side}) ${one(c.author)}: ${one(c.body)}`,
    );
  return out.join("\n");
}

/** Where a command writes. */
export type Output = Pick<NodeJS.WritableStream, "write">;

/**
 * Runs `board review <sub>` with its options and positionals as src/commands/table.ts read them (`values`:
 * repo, base, title, summary, pr, reviewer, state, mine, needs-me, json). Resolves to the exit code.
 */
export async function runReview(
  sub: string,
  values: Values,
  positionals: string[],
  {
    client,
    root,
    stdout = process.stdout,
    stderr = process.stderr,
  }: { client: Client; root: string; stdout?: Output; stderr?: Output },
): Promise<number> {
  const id = positionals[0] ?? "";
  const repo = textOption(values, "repo");
  const base = textOption(values, "base");
  const print = <T>(v: T, human: (v: T) => string) =>
    stdout.write(`${values.json ? JSON.stringify(v) : human(v)}\n`);
  try {
    if (sub === "open") {
      print(
        await openReview({
          client,
          dir: repoDir(root, repo ?? ""),
          repo: repo ?? "",
          base,
          title: textOption(values, "title"),
          summary: textOption(values, "summary"),
          pr: textOption(values, "pr"),
          reviewers: textOptions(values, "reviewer").map((r) =>
            r.replace(/^@/, ""),
          ),
        }),
        (r) => described(r, "opened"),
      );
    } else if (sub === "revise") {
      print(
        await reviseReview({
          client,
          root,
          id,
          repo,
          base,
          summary: textOption(values, "summary"),
          dir: repo ? repoDir(root, repo) : undefined,
        }),
        (r) => described(r, "revised"),
      );
    } else if (sub === "list") {
      const list = await listReviews({
        client,
        state: textOption(values, "state"),
        needsMe: !!values["needs-me"],
        mine: !!values.mine,
      });
      for (const r of list) print(r, line);
    } else {
      print(await showReview({ client, id }), shown);
    }
    return 0;
  } catch (e) {
    const why = messageOf(e);
    stderr.write(
      `error: ${e instanceof GatewayError ? stripControls(why, { lines: true }) : why}\n`,
    );
    return statusOf(e) === 409 ? 3 : 1;
  }
}
