// src/review.js -- a review as the app shows it (gateway's src/reviews.js): the list in its three
// sections, a revision's files and lines, where a comment is anchored, the drafts a person keeps until
// "Submit comments", and the files they marked viewed. Pure: no React, no DOM (review.test.js).
//
// An ANCHOR is what the gateway checks a comment against: {revision, path, side, line}, where `side`
// is `old` (the line as it was, a removed line) or `new` (as it is now: an added line, and a line of
// context too, so a comment on context sits on the same anchor in the unified and the split view).

import { isAgent } from './chat-store.js';
import { parsePatch } from './diff.js';

/** The app's own address of one review. */
export const reviewPath = (id) => `/reviews/${encodeURIComponent(String(id || ''))}`;

const newestFirst = (a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0) || String(a.id).localeCompare(String(b.id));

/**
 * The list in its sections: what waits on me (`needs_me`, the gateway's own rule), the rest still open,
 * and the closed ones. Newest change first in each.
 */
export function groupReviews(list) {
  const out = { needs: [], open: [], closed: [] };
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || !r.id) continue;
    if (r.state === 'closed') out.closed.push(r);
    else if (r.needs_me) out.needs.push(r);
    else out.open.push(r);
  }
  out.needs.sort(newestFirst);
  out.open.sort(newestFirst);
  out.closed.sort(newestFirst);
  return out;
}

/** Who may decide on a review and write on it: a person, never an agent signed in as one. */
export const canDecide = (me) => !!me && !isAgent(me);

/** The decisions a person is offered for a review in `state`. */
export function decisions(state) {
  switch (state) {
    case 'open':
      return ['approved', 'changes_requested', 'closed'];
    case 'changes_requested':
      return ['approved', 'closed'];
    case 'approved':
      return ['changes_requested', 'closed'];
    case 'closed':
      return ['open'];
    default:
      return [];
  }
}

// ---- a revision's files -------------------------------------------------------------------

// A path whose content never leaves the pod (packages/coordinator/src/diff-safety.mjs `isSecretPath`):
// the review lists it with its counts and shows none of its lines.
const SECRET_PATH = /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|[^/]*\.(pem|key|p12|pfx|keystore|jks)|[^/]*credentials[^/]*|[^/]*secrets?\.[a-z]+)$/i;

const looksSecret = (path) => SECRET_PATH.test(String(path || ''));

/**
 * A revision's files as the page shows them, in the order the revision lists them: each with its parsed
 * lines (`diff`, from the patch; null when the patch has none), and `withheld` when its lines were kept
 * back because its path looks like a secret. A file the patch has and the list lacks is shown too.
 */
export function reviewFiles(files, patch) {
  const diffs = new Map(parsePatch(patch).map((d) => [d.path, d]));
  const out = [];
  const seen = new Set();
  for (const f of Array.isArray(files) ? files : []) {
    if (!f || typeof f.path !== 'string' || seen.has(f.path)) continue;
    seen.add(f.path);
    const diff = diffs.get(f.path) || null;
    out.push({ path: f.path, status: f.status || 'M', added: Number(f.added) || 0, removed: Number(f.removed) || 0, diff, withheld: !diff && (!!f.withheld || !!f.hidden || looksSecret(f.path)) });
  }
  for (const [path, diff] of diffs) {
    if (seen.has(path)) continue;
    out.push({ path, status: diff.isNew ? 'A' : diff.isDeleted ? 'D' : 'M', added: diff.added, removed: diff.removed, diff, withheld: false });
  }
  return out;
}

/**
 * The files as a tree a phone can read: a row per folder (its whole path, once) and its files under it,
 * folders in order, the files at the top level first. `[{kind: 'dir', path} | {kind: 'file', file, name, depth}]`.
 */
export function fileTree(files) {
  const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const byDir = new Map();
  for (const f of files || []) {
    const d = dirOf(f.path);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(f);
  }
  const rows = [];
  for (const d of [...byDir.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))) {
    if (d) rows.push({ kind: 'dir', path: d });
    for (const f of byDir.get(d).sort((a, b) => a.path.localeCompare(b.path))) rows.push({ kind: 'file', file: f, name: d ? f.path.slice(d.length + 1) : f.path, depth: d ? 1 : 0 });
  }
  return rows;
}

/**
 * A file's lines side by side: a hunk header or a note across both columns, context on both, and in a
 * run of changes the removed lines paired with the added ones in order.
 * `[{full: line} | {left: line | null, right: line | null}]`
 */
export function splitRows(lines) {
  const rows = [];
  let dels = [];
  let adds = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i += 1) rows.push({ left: dels[i] || null, right: adds[i] || null });
    dels = [];
    adds = [];
  };
  for (const l of lines || []) {
    if (l.kind === 'del') {
      if (adds.length) flush();
      dels.push(l);
    } else if (l.kind === 'add') adds.push(l);
    else {
      flush();
      rows.push(l.kind === 'ctx' ? { left: l, right: l } : { full: l });
    }
  }
  flush();
  return rows;
}

/** Every line that holds `query` (any case): `[{path, index}]`, in the order the page shows them. */
export function findHits(files, query, limit = 1000) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const out = [];
  for (const f of files || []) {
    if (!f.diff) continue;
    f.diff.lines.forEach((l, index) => {
      if (out.length < limit && l.kind !== 'hunk' && l.kind !== 'note' && l.text.toLowerCase().includes(q)) out.push({ path: f.path, index });
    });
  }
  return out;
}

/** `text` cut where `query` is found (any case): `[{text, hit}]`, for marking it. */
export function highlight(text, query) {
  const s = String(text ?? '');
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [{ text: s, hit: false }];
  const out = [];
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
export function lineAnchor(l) {
  if (!l) return null;
  if (l.kind === 'del' && l.oldNo) return { side: 'old', line: l.oldNo };
  if ((l.kind === 'add' || l.kind === 'ctx') && l.newNo) return { side: 'new', line: l.newNo };
  return null;
}

/** One key per anchor: a thread's, and a draft's. */
export const anchorKey = (a) => `${Number(a.revision) || 0}|${a.side === 'old' ? 'old' : 'new'}|${Number(a.line) || 0}|${a.path}`;

/** A revision's comments by their anchor (a Map of key -> comments, oldest first). */
export function threadsOf(comments, revision) {
  const out = new Map();
  for (const c of comments || []) {
    if (c.revision !== revision) continue;
    const k = anchorKey(c);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(c);
  }
  for (const list of out.values()) list.sort((a, b) => (a.id || 0) - (b.id || 0));
  return out;
}

/** The comments not on this revision: they stay with the revision they were made on. */
export const otherRevisions = (comments, revision) => (comments || []).filter((c) => c.revision !== revision);

/** The comments a person may still send to the agent: the unresolved ones. */
export const sendable = (comments) => (comments || []).filter((c) => !c.resolved);

/** How many comments a file of this revision has that nobody resolved. */
export function unresolvedIn(comments, revision, path) {
  return (comments || []).filter((c) => c.revision === revision && c.path === path && !c.resolved).length;
}

// ---- drafts: kept in this browser until "Submit comments" ----------------------------------

export const draftsKey = (id) => `clanker.reviewDrafts.${id}`;
const MAX_DRAFTS = 100;

/** The drafts kept for a review (a stored string), each checked; anything else is none. */
export function parseDrafts(raw) {
  let list = [];
  try {
    list = JSON.parse(raw || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((d) => d && typeof d.path === 'string' && (d.side === 'old' || d.side === 'new') && Number.isInteger(d.line) && d.line > 0 && Number.isInteger(d.revision) && d.revision > 0 && typeof d.body === 'string')
    .map((d) => ({ key: anchorKey(d), revision: d.revision, path: d.path, side: d.side, line: d.line, body: d.body }))
    .slice(0, MAX_DRAFTS);
}

/** The draft at `anchor` set to `body` (one per anchor, kept where it was); an empty body takes it away. */
export function putDraft(drafts, anchor, body) {
  const key = anchorKey(anchor);
  const text = String(body ?? '');
  const list = drafts || [];
  if (!text.trim()) return list.filter((d) => d.key !== key);
  const next = { key, revision: anchor.revision, path: anchor.path, side: anchor.side, line: anchor.line, body: text };
  return list.some((d) => d.key === key) ? list.map((d) => (d.key === key ? next : d)) : [...list, next].slice(0, MAX_DRAFTS);
}

export const dropDraft = (drafts, key) => (drafts || []).filter((d) => d.key !== key);

/** What "Submit comments" sends: one batch, the drafts with something written, as the gateway takes them. */
export function draftBatch(drafts) {
  return (drafts || []).filter((d) => d.body.trim()).map((d) => ({ revision: d.revision, path: d.path, side: d.side, line: d.line, body: d.body.trim() }));
}

/** The drafts as stored (the anchor's key is worked out again on reading). */
export const serializeDrafts = (drafts) => JSON.stringify((drafts || []).map(({ revision, path, side, line, body }) => ({ revision, path, side, line, body })));

// ---- viewed: a person's marks, per review, revision and file -------------------------------

export const viewedKey = (id) => `clanker.reviewViewed.${id}`;
const viewedMark = (revision, path) => `${Number(revision) || 0}:${path}`;
const MAX_VIEWED = 5000;

export function parseViewed(raw) {
  try {
    const list = JSON.parse(raw || '[]');
    return new Set(Array.isArray(list) ? list.filter((x) => typeof x === 'string').slice(-MAX_VIEWED) : []);
  } catch {
    return new Set();
  }
}

export const isViewed = (set, revision, path) => !!set && set.has(viewedMark(revision, path));

/** A new set with this file of this revision marked viewed (`on`), or not; a new revision starts unmarked. */
export function setViewed(set, revision, path, on) {
  const next = new Set(set || []);
  if (on) next.add(viewedMark(revision, path));
  else next.delete(viewedMark(revision, path));
  return next;
}

export const serializeViewed = (set) => JSON.stringify([...(set || [])].slice(-MAX_VIEWED));

/** How many of a revision's files are marked viewed. */
export const viewedCount = (set, revision, files) => (files || []).filter((f) => isViewed(set, revision, f.path)).length;
