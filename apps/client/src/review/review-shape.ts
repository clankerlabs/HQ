// src/review/review-shape.ts -- what the three review screens agree on: the shapes of a review as the gateway
// sends it (apps/gateway/src/workspace/reviews.ts `summary`, `revisionView`, `commentView`), of a comment's anchor
// and a draft, and how a thrown failure is read.

import type { PatchFile } from "./diff.ts";

export type ReviewState = "open" | "changes_requested" | "approved" | "closed";

/** The side of a diff a comment sits on: `old` (a removed line) or `new` (an added line, or context). */
export type Side = "old" | "new";

/** Where a comment on one parsed line is anchored. */
export interface LineAnchor {
  side: Side;
  line: number;
}

/** What the gateway checks a comment against. */
export interface Anchor extends LineAnchor {
  revision: number;
  path: string;
}

/** One file as a revision lists it. */
export interface RevisionFile {
  path: string;
  status?: string;
  added?: number;
  removed?: number;
  withheld?: boolean;
  hidden?: boolean;
}

/** One revision of a review; `patch` only when it was read on its own. */
export interface ReviewRevision {
  n: number;
  base: string | null;
  head: string | null;
  files: RevisionFile[];
  added: number;
  removed: number;
  created_at: number;
  patch?: string;
}

/** What one person says of the latest revision. */
export type Decision = "approved" | "changes_requested";

/** One person's decision. */
interface PersonDecision {
  login: string;
  decision: Decision;
}

/** Who has the review open, and the file they look at. */
export interface ReviewReader {
  login: string;
  path: string | null;
}

/** A file somebody has viewed. */
export interface ViewedMark {
  path: string;
  login: string;
}

/** What a list shows of a review. */
export interface ReviewSummary {
  id: string;
  repo: string;
  title: string;
  author: string;
  author_agent: string | null;
  /** Who was asked by name: it is approved once all of them approved. */
  reviewers: string[];
  decisions: PersonDecision[];
  pr_url: string | null;
  state: ReviewState;
  revision: number;
  base: string | null;
  head: string | null;
  files: number;
  added: number;
  removed: number;
  unresolved: number;
  /** The conversation it was asked for in, when an agent opened it from one. */
  asked_in: string | null;
  created_at: number;
  updated_at: number;
  needs_me?: boolean;
}

/** A comment on a line of a revision. */
export interface ReviewComment extends Anchor {
  id: number;
  body: string;
  author: string;
  resolved: boolean;
  sent_at: number | null;
  created_at: number;
}

/** A review in full: its revisions, the latest patch and every comment. */
export interface ReviewDetail extends ReviewSummary {
  revisions: ReviewRevision[];
  patch: string;
  comments: ReviewComment[];
}

/** A comment kept in this browser until "Finish review". */
export interface ReviewDraft extends Anchor {
  key: string;
  body: string;
}

/** One file of a revision as the page shows it: its parsed lines, or none when they were withheld. */
export interface ReviewFile {
  path: string;
  status: string;
  added: number;
  removed: number;
  diff: PatchFile | null;
  withheld: boolean;
}

/** A line that holds the words searched for: its file and its place among that file's lines. */
export interface FindHit {
  path: string;
  index: number;
}
