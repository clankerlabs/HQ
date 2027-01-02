// src/review/review.ts -- a review as the app shows it (gateway's src/workspace/reviews.ts): the list in its three
// sections, a revision's files and lines, where a comment is anchored, the drafts a person keeps until
// "Finish review", what each person decided, who has it open and which files they viewed. Pure: no React, no DOM (review.test.ts).
//
// An ANCHOR is what the gateway checks a comment against: {revision, path, side, line}, where `side`
// is `old` (the line as it was, a removed line) or `new` (as it is now: an added line, and a line of
// context too, so a comment on context sits on the same anchor in the unified and the split view).

import { isSameName } from "@clankerlabs/common/core/values";
import { isAgent } from "../chat/chat-store.ts";
import { parsePatch, type PatchFile, type PatchLine } from "./diff.ts";
import type {
  Anchor,
  Decision,
  FindHit,
  LineAnchor,
  ReviewDraft,
  ReviewFile,
  ReviewReader,
  ReviewSummary,
  RevisionFile,
  ViewedMark,
} from "./review-shape.ts";

/** A row of a file tree: a folder (its whole path, once) or a file under it. */
export type TreeRow<F extends { path: string }> =
  | { kind: "dir"; path: string }
  | { kind: "file"; file: F; name: string; depth: number };

/** A row of the split view: one line across both columns, or a left and a right. */
export type SplitRow =
  | { full: PatchLine }
  | { left: PatchLine | null; right: PatchLine | null };

/** A text cut for marking: the parts, and which of them is the match. */
export interface TextPart {
  text: string;
  hit: boolean;
}

/** A comment as the thread helpers read it. */
export interface Anchored extends Anchor {
  id?: number;
  resolved?: boolean;
}

/** What "Finish review" posts for one draft. */
export interface DraftComment extends Anchor {
  body: string;
}

/** The app's own address of one review. */
export const reviewPath = (id?: unknown): string =>
  `/reviews/${encodeURIComponent(String(id || ""))}`;

/** Who may decide on a review and write on it: a person, never an agent signed in as one. */
export const canDecide = (me?: string | null): boolean => !!me && !isAgent(me);

/** What this person decided on the latest revision, if anything. */
export const decisionOf = (
  review: Pick<ReviewSummary, "decisions">,
  me?: string | null,
): Decision | null =>
  review.decisions.find((d) => isSameName(d.login, me ?? ""))?.decision ?? null;

const DECISIONS: readonly Decision[] = ["approved", "changes_requested"];

/** The decisions a person is offered: each but the one they made. A closed review takes none. */
export const offered = (
  review: Pick<ReviewSummary, "state" | "decisions">,
  me?: string | null,
): Decision[] =>
  review.state === "closed"
    ? []
    : DECISIONS.filter((d) => d !== decisionOf(review, me));

/** One person of a review: what they decided, whether they were asked, whether they have it open. */
export interface ReviewPerson {
  login: string;
  decision: Decision | null;
  asked: boolean;
  here: boolean;
}

/** Everyone a review shows: who was asked, who decided anyway, then who else has it open. `me` is there only with a part in it. */
export function peopleOf(
  review: Pick<ReviewSummary, "reviewers" | "decisions">,
  readers: readonly ReviewReader[],
  me?: string | null,
): ReviewPerson[] {
  const has = (list: readonly string[], login: string) =>
    list.some((x) => isSameName(x, login));
  const here = readers.map((r) => r.login);
  const logins: string[] = [];
  for (const login of [
    ...review.reviewers,
    ...review.decisions.map((d) => d.login),
    ...here.filter((x) => !isSameName(x, me ?? "")),
  ])
    if (!has(logins, login)) logins.push(login);
  return logins.map((login) => ({
    login,
    decision: decisionOf(review, login),
    asked: has(review.reviewers, login),
    here: has(here, login),
  }));
}

/** The others who look at this file now. */
export const readingNow = (
  readers: readonly ReviewReader[],
  path: string,
  me?: string | null,
): string[] =>
  readers
    .filter((r) => r.path === path && !isSameName(r.login, me ?? ""))
    .map((r) => r.login);

// ---- a revision's files -------------------------------------------------------------------

// A path whose content never leaves the pod (packages/coordinator/src/board/diff-safety.ts `isSecretPath`):
// the review lists it with its counts and shows none of its lines.
const SECRET_PATH =
  /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|[^/]*\.(pem|key|p12|pfx|keystore|jks)|[^/]*credentials[^/]*|[^/]*secrets?\.[a-z]+)$/i;

const looksSecret = (path?: unknown): boolean =>
  SECRET_PATH.test(String(path || ""));

/**
 * A revision's files as the page shows them, in the order the revision lists them: each with its parsed
 * lines (`diff`, from the patch; null when the patch has none), and `withheld` when its lines were kept
 * back because its path looks like a secret. A file the patch has and the list lacks is shown too.
 */
export function reviewFiles(
  files?: readonly (RevisionFile | null | undefined)[] | null,
  patch?: string | null,
): ReviewFile[] {
  const diffs = new Map<string, PatchFile>(
    parsePatch(patch).map((d) => [d.path, d]),
  );
  const out: ReviewFile[] = [];
  const seen = new Set<string>();
  for (const f of Array.isArray(files) ? files : []) {
    if (!f || typeof f.path !== "string" || seen.has(f.path)) continue;
    seen.add(f.path);
    const diff = diffs.get(f.path) || null;
    out.push({
      path: f.path,
      status: f.status || "M",
      added: Number(f.added) || 0,
      removed: Number(f.removed) || 0,
      diff,
      withheld: !diff && (!!f.withheld || !!f.hidden || looksSecret(f.path)),
    });
  }
  for (const [path, diff] of diffs) {
    if (seen.has(path)) continue;
    out.push({
      path,
      status: diff.isNew ? "A" : diff.isDeleted ? "D" : "M",
      added: diff.added,
      removed: diff.removed,
      diff,
      withheld: false,
    });
  }
  return out;
}

const SHORT = { files: 3, lines: 80 };
/** Is a change short enough to be read whole in the conversation it was asked for in? */
export const isShort = (files: readonly ReviewFile[]): boolean =>
  files.length <= SHORT.files &&
  files.reduce((n, f) => n + (f.diff?.lines.length ?? 0), 0) <= SHORT.lines;

/**
 * The files as a tree a phone can read: a row per folder (its whole path, once) and its files under it,
 * folders in order, the files at the top level first. `[{kind: 'dir', path} | {kind: 'file', file, name, depth}]`.
 */
export function fileTree<F extends { path: string }>(
  files?: readonly F[] | null,
): TreeRow<F>[] {
  const dirOf = (p: string): string =>
    p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
  const byDir = new Map<string, F[]>();
  for (const f of files || []) {
    const d = dirOf(f.path);
    const list = byDir.get(d);
    if (list) list.push(f);
    else byDir.set(d, [f]);
  }
  const rows: TreeRow<F>[] = [];
  for (const [d, list] of [...byDir.entries()].sort(([a], [b]) =>
    a === "" ? -1 : b === "" ? 1 : a.localeCompare(b),
  )) {
    if (d) rows.push({ kind: "dir", path: d });
    for (const f of list.sort((a, b) => a.path.localeCompare(b.path)))
      rows.push({
        kind: "file",
        file: f,
        name: d ? f.path.slice(d.length + 1) : f.path,
        depth: d ? 1 : 0,
      });
  }
  return rows;
}

/**
 * A file's lines side by side: a hunk header or a note across both columns, context on both, and in a
 * run of changes the removed lines paired with the added ones in order.
 * `[{full: line} | {left: line | null, right: line | null}]`
 */
export function splitRows(lines?: readonly PatchLine[] | null): SplitRow[] {
  const rows: SplitRow[] = [];
  let dels: PatchLine[] = [];
  let adds: PatchLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i += 1)
      rows.push({ left: dels[i] || null, right: adds[i] || null });
    dels = [];
    adds = [];
  };
  for (const l of lines || []) {
    if (l.kind === "del") {
      if (adds.length) flush();
      dels.push(l);
    } else if (l.kind === "add") adds.push(l);
    else {
      flush();
      rows.push(l.kind === "ctx" ? { left: l, right: l } : { full: l });
    }
  }
  flush();
  return rows;
}

/** Every line that holds `query` (any case): `[{path, index}]`, in the order the page shows them. */
export function findHits(
  files:
    | readonly { path: string; diff?: { lines: readonly PatchLine[] } | null }[]
    | null
    | undefined,
  query?: unknown,
  limit = 1000,
): FindHit[] {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  if (!q) return [];
  const out: FindHit[] = [];
  for (const f of files || []) {
    if (!f.diff) continue;
    f.diff.lines.forEach((l, index) => {
      if (
        out.length < limit &&
        l.kind !== "hunk" &&
        l.kind !== "note" &&
        l.text.toLowerCase().includes(q)
      )
        out.push({ path: f.path, index });
    });
  }
  return out;
}

/** `text` cut where `query` is found (any case): `[{text, hit}]`, for marking it. */
export function highlight(text?: unknown, query?: unknown): TextPart[] {
  const s = String(text ?? "");
  const q = String(query || "")
    .trim()
    .toLowerCase();
  if (!q) return [{ text: s, hit: false }];
  const out: TextPart[] = [];
  const low = s.toLowerCase();
  let at = 0;
  for (let i = low.indexOf(q); i !== -1; i = low.indexOf(q, at)) {
    if (i > at) out.push({ text: s.slice(at, i), hit: false });
    out.push({ text: s.slice(i, i + q.length), hit: true });
    at = i + q.length;
  }
  if (at < s.length || !out.length) out.push({ text: s.slice(at), hit: false });
  return out;
}

// ---- anchors and threads --------------------------------------------------------------------

/** Where a comment on this parsed line is anchored ({side, line}), or null for a line that takes none. */
export function lineAnchor(
  l?: Pick<PatchLine, "kind" | "oldNo" | "newNo"> | null,
): LineAnchor | null {
  if (!l) return null;
  if (l.kind === "del" && l.oldNo) return { side: "old", line: l.oldNo };
  if ((l.kind === "add" || l.kind === "ctx") && l.newNo)
    return { side: "new", line: l.newNo };
  return null;
}

/** One key per anchor: a thread's, and a draft's. */
export const anchorKey = (a: Anchor): string =>
  `${Number(a.revision) || 0}|${a.side === "old" ? "old" : "new"}|${Number(a.line) || 0}|${a.path}`;

/** A revision's comments by their anchor (a Map of key -> comments, oldest first). */
export function threadsOf<C extends Anchored>(
  comments: readonly C[] | null | undefined,
  revision: number,
): Map<string, C[]> {
  const out = new Map<string, C[]>();
  for (const c of comments || []) {
    if (c.revision !== revision) continue;
    const k = anchorKey(c);
    const list = out.get(k);
    if (list) list.push(c);
    else out.set(k, [c]);
  }
  for (const list of out.values())
    list.sort((a, b) => (a.id || 0) - (b.id || 0));
  return out;
}

/** The comments not on this revision: they stay with the revision they were made on. */
export const otherRevisions = <C extends { revision: number }>(
  comments: readonly C[] | null | undefined,
  revision: number,
): C[] => (comments || []).filter((c) => c.revision !== revision);

/** The comments a person may still send to the agent: the unresolved ones. */
export const sendable = <C extends { resolved?: boolean }>(
  comments?: readonly C[] | null,
): C[] => (comments || []).filter((c) => !c.resolved);

/** How many comments a file of this revision has that nobody resolved. */
export function unresolvedIn(
  comments: readonly Anchored[] | null | undefined,
  revision: number,
  path: string,
): number {
  return (comments || []).filter(
    (c) => c.revision === revision && c.path === path && !c.resolved,
  ).length;
}

// ---- drafts: kept in this browser until "Finish review" ----------------------------------

/** A draft as it was stored: an anchor and a body (the key is worked out again on reading). */
const isStoredDraft = (d: unknown): d is DraftComment =>
  typeof d === "object" &&
  d !== null &&
  "path" in d &&
  typeof d.path === "string" &&
  "side" in d &&
  (d.side === "old" || d.side === "new") &&
  "line" in d &&
  typeof d.line === "number" &&
  Number.isInteger(d.line) &&
  d.line > 0 &&
  "revision" in d &&
  typeof d.revision === "number" &&
  Number.isInteger(d.revision) &&
  d.revision > 0 &&
  "body" in d &&
  typeof d.body === "string";

export const draftsKey = (id?: unknown): string => `clanker.reviewDrafts.${id}`;
const MAX_DRAFTS = 100;

/** The drafts kept for a review (a stored string), each checked; anything else is none. */
export function parseDrafts(raw?: string | null): ReviewDraft[] {
  let list: unknown;
  try {
    list = JSON.parse(raw || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter(isStoredDraft)
    .map((d) => ({
      key: anchorKey(d),
      revision: d.revision,
      path: d.path,
      side: d.side,
      line: d.line,
      body: d.body,
    }))
    .slice(0, MAX_DRAFTS);
}

/** The draft at `anchor` set to `body` (one per anchor, kept where it was); an empty body takes it away. */
export function putDraft(
  drafts: readonly ReviewDraft[] | null | undefined,
  anchor: Anchor,
  body?: unknown,
): ReviewDraft[] {
  const key = anchorKey(anchor);
  const text = String(body ?? "");
  const list = drafts || [];
  if (!text.trim()) return list.filter((d) => d.key !== key);
  const next: ReviewDraft = {
    key,
    revision: anchor.revision,
    path: anchor.path,
    side: anchor.side,
    line: anchor.line,
    body: text,
  };
  return list.some((d) => d.key === key)
    ? list.map((d) => (d.key === key ? next : d))
    : [...list, next].slice(0, MAX_DRAFTS);
}

export const dropDraft = (
  drafts: readonly ReviewDraft[] | null | undefined,
  key: string,
): ReviewDraft[] => (drafts || []).filter((d) => d.key !== key);

/** What "Finish review" posts: one batch, the drafts with something written, as the gateway takes them. */
export function draftBatch(
  drafts?: readonly DraftComment[] | null,
): DraftComment[] {
  return (drafts || [])
    .filter((d) => d.body.trim())
    .map((d) => ({
      revision: d.revision,
      path: d.path,
      side: d.side,
      line: d.line,
      body: d.body.trim(),
    }));
}

/** The drafts as stored (the anchor's key is worked out again on reading). */
export const serializeDrafts = (
  drafts?: readonly DraftComment[] | null,
): string =>
  JSON.stringify(
    (drafts || []).map(({ revision, path, side, line, body }) => ({
      revision,
      path,
      side,
      line,
      body,
    })),
  );

// ---- viewed: the files of a revision each person has marked ------------------------------------

/** What I marked on this page, by file: it stands before the gateway has answered. */
export type MyMarks = ReadonlyMap<string, boolean>;

/** The marks as they stand: everybody's, with what I just changed of mine. */
export function marksWith(
  marks: readonly ViewedMark[],
  mine: MyMarks,
  me: string,
): ViewedMark[] {
  return [
    ...marks.filter((m) => !(isSameName(m.login, me) && mine.has(m.path))),
    ...[...mine].flatMap(([path, on]) => (on ? [{ path, login: me }] : [])),
  ];
}

export const isViewed = (
  marks: readonly ViewedMark[],
  path: string,
  me?: string | null,
): boolean =>
  marks.some((m) => m.path === path && isSameName(m.login, me ?? ""));

/** The others who viewed this file. */
export const viewedBy = (
  marks: readonly ViewedMark[],
  path: string,
  me?: string | null,
): string[] =>
  marks
    .filter((m) => m.path === path && !isSameName(m.login, me ?? ""))
    .map((m) => m.login);

/** How many of the files I viewed, and how many anybody did. */
export function viewedCounts(
  marks: readonly ViewedMark[],
  files: readonly { path: string }[],
  me?: string | null,
): { mine: number; anybody: number } {
  return {
    mine: files.filter((f) => isViewed(marks, f.path, me)).length,
    anybody: files.filter((f) => marks.some((m) => m.path === f.path)).length,
  };
}
