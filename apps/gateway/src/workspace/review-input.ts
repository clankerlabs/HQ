// What a request about a review carries, every value of it checked and bounded.
import { isObject } from "@clankerlabs/common/core/values";
import { hasControls, plainText } from "../shared/text.ts";
import { TEXT_MAX } from "../board/text-limits.ts";
import { utf8 } from "../shared/encoding.ts";
import { Refused } from "../shared/http.ts";
import { type JsonObject, string, isEmpty } from "../shared/json.ts";
import { AGENT_LABEL_RE, LOGIN_RE } from "../shared/names.ts";
import { isPublicLink } from "./hooks.ts";
import { agentParts } from "./host.ts";
import { type PatchLines, showsLine, type Side } from "./patch.ts";
import { COMMIT_RE } from "./repositories.ts";

/** The bounds. A comment is a message, so it is held to a message's limit. */
export const REVIEW_MAX = {
  patchBytes: 512 * 1024,
  files: 2000,
  path: 1000,
  title: 300,
  summary: 4000,
  note: 4000,
  body: TEXT_MAX,
  reviewers: 20,
  revisions: 50,
  batch: 100,
  comments: 2000,
  prUrl: 500,
} as const;

const BASE_RE = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]{0,199}$/;
const FILE_STATUS_RE = /^[A-Za-z]{1,12}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Who asks: a person, or an agent of theirs. */
export interface Reviewer {
  readonly id: string;
  readonly login: string;
  /** The agent's name; null for a person. */
  readonly label: string | null;
}
export interface ChangedFile {
  readonly path: string;
  readonly status: string;
  readonly added: number;
  readonly removed: number;
}
export interface Revision {
  readonly base: string;
  readonly head: string;
  readonly patch: string;
  readonly files: readonly ChangedFile[];
}
export interface DraftComment {
  readonly revision: number;
  readonly path: string;
  readonly side: Side;
  readonly line: number;
  readonly body: string;
}

export const bad = (code: string, detail: string, status = 400): Refused =>
  new Refused(status, code, detail);
const natural = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0
    ? Math.min(value, 1e9)
    : 0;
export const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1;

/** `alice` is a person and `alice.pod` an agent of theirs; anything else is nobody. */
export function reviewerOf(id: string): Reviewer | null {
  const { owner: login, label } = agentParts(id) ?? { owner: id, label: null };
  return LOGIN_RE.test(login) && (label === null || AGENT_LABEL_RE.test(label))
    ? { id, login, label }
    : null;
}

/** Plain text: control characters other than newline and tab are dropped. `where` begins the sentence of a refusal. */
export function requiredText(
  value: unknown,
  name: string,
  max: number,
  where = "",
): string {
  if (!isEmpty(value) && typeof value !== "string")
    throw bad(`bad_${name}`, `${where}${name} is a string`);
  const text = plainText(string(value)).trim();
  if (!text) throw bad(`bad_${name}`, `${where}${name} is required`);
  if (text.length > max)
    throw bad(`bad_${name}`, `${where}${name} is at most ${max} characters`);
  return text;
}

function filesOf(value: unknown): ChangedFile[] {
  if (!Array.isArray(value))
    throw bad("bad_files", "files is a list of {path, status, added, removed}");
  if (value.length > REVIEW_MAX.files)
    throw bad(
      "too_many",
      `a review shows at most ${REVIEW_MAX.files} files`,
      413,
    );
  const seen = new Set<string>();
  return value.map((file: unknown, i) => {
    if (!isObject(file))
      throw bad("bad_files", `files.${i} is {path, status, added, removed}`);
    const { path, status = "M" } = file;
    if (
      typeof path !== "string" ||
      !path ||
      path.length > REVIEW_MAX.path ||
      hasControls(path)
    )
      throw bad(
        "bad_files",
        `files.${i}.path is a path of at most ${REVIEW_MAX.path} characters`,
      );
    if (seen.has(path))
      throw bad("bad_files", `files.${i}.path is listed twice`);
    seen.add(path);
    if (typeof status !== "string" || !FILE_STATUS_RE.test(status))
      throw bad(
        "bad_files",
        `files.${i}.status is a word such as M, A, D or R`,
      );
    return {
      path,
      status,
      added: natural(file.added),
      removed: natural(file.removed),
    };
  });
}

/** A revision's range and contents. `previousBase` is the base when the body names none. */
export function revisionOf(body: JsonObject, previousBase?: string): Revision {
  const { base = previousBase, patch } = body;
  if (typeof base !== "string" || !BASE_RE.test(base))
    throw bad("bad_base", "base is the ref or commit the range starts from");
  const head = string(body.head).toLowerCase();
  if (!COMMIT_RE.test(head))
    throw bad("bad_head", "head is the pushed commit the range ends at");
  if (typeof patch !== "string")
    throw bad("bad_patch", "patch is the range's unified diff, as a string");
  if (utf8(patch).length > REVIEW_MAX.patchBytes)
    throw bad(
      "too_large",
      `a patch is at most ${REVIEW_MAX.patchBytes} bytes`,
      413,
    );
  return { base, head, patch, files: filesOf(body.files) };
}

export const optionalText = (
  value: unknown,
  name: string,
  max: number,
): string | null =>
  isEmpty(value) || value === "" ? null : requiredText(value, name, max);

export function prUrlOf(value: unknown): string | null {
  if (isEmpty(value)) return null;
  const url = requiredText(value, "pr_url", REVIEW_MAX.prUrl);
  if (!isPublicLink(url))
    throw bad("bad_pr_url", "pr_url is an https URL without credentials");
  return url;
}

export function askedInOf(value: unknown): string | null {
  if (isEmpty(value)) return null;
  if (typeof value !== "string" || !MESSAGE_ID_RE.test(value))
    throw bad("bad_asked_in", "asked_in is the id of a message on the board");
  return value;
}

/** The logins asked to review, each once. */
export function reviewersOf(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > REVIEW_MAX.reviewers)
    throw bad(
      "bad_reviewers",
      `reviewers is a list of at most ${REVIEW_MAX.reviewers} logins`,
    );
  const logins = new Map<string, string>();
  for (const name of value) {
    const reviewer = reviewerOf(string(name).replace(/^@/, ""));
    if (!reviewer || reviewer.label !== null)
      throw bad("bad_reviewers", "a reviewer is a person's login");
    const key = reviewer.login.toLowerCase();
    if (!logins.has(key)) logins.set(key, reviewer.login);
  }
  return [...logins.values()];
}

/** A person's drafts, each anchored in a line its revision shows. One that is wrong refuses the batch. */
export function draftsOf(
  value: unknown,
  latest: number,
  revisionAt: (
    n: number,
  ) => { paths: ReadonlySet<string>; lines: PatchLines } | null,
): DraftComment[] {
  if (!Array.isArray(value) || !value.length)
    throw bad(
      "bad_comments",
      "comments is a list of {revision?, path, side, line, body}",
    );
  if (value.length > REVIEW_MAX.batch)
    throw bad(
      "too_many",
      `a batch holds at most ${REVIEW_MAX.batch} comments`,
      413,
    );
  return value.map((draft: unknown, i) => {
    if (!isObject(draft))
      throw bad(
        "bad_comments",
        `comments.${i} is {revision?, path, side, line, body}`,
      );
    const { revision = latest, path, side = "new", line } = draft;
    const shown = isCount(revision) ? revisionAt(revision) : null;
    if (!isCount(revision) || !shown)
      throw bad(
        "bad_anchor",
        `comments.${i}.revision is a revision of this review`,
      );
    if (typeof path !== "string" || !shown.paths.has(path))
      throw bad(
        "bad_anchor",
        `comments.${i}.path is a file of revision ${revision}`,
      );
    if (side !== "old" && side !== "new")
      throw bad("bad_anchor", `comments.${i}.side is old or new`);
    if (!isCount(line))
      throw bad("bad_anchor", `comments.${i}.line is a line number`);
    if (!showsLine(shown.lines, path, side, line))
      throw bad(
        "bad_anchor",
        `comments.${i}: line ${line} of ${path} (${side}) is not in revision ${revision}'s patch`,
      );
    return {
      revision,
      path,
      side,
      line,
      body: requiredText(draft.body, "body", REVIEW_MAX.body, `comments.${i}.`),
    };
  });
}
