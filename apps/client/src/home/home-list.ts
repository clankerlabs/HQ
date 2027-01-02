// src/home/home-list.ts -- Home as one list: what needs me, what my agents work on, what is done. Each conversation is in it
// ONCE: one that waits on me (a question, a sign-in, a review, an answer that failed) is under "Needs you" and nowhere
// else until I dealt with it. Plain TypeScript (home-list.test.ts).

import type { InboxItem } from "./inbox.ts";
import type { Recent } from "./recent.ts";

export interface HomeList {
  needs: InboxItem[];
  working: Recent[];
  done: Recent[];
}

const WORKING = new Set<Recent["standing"]>([
  "running",
  "stopping",
  "stale",
  "asked",
]);

/** The conversation a thing is about: two things of one conversation are one line. */
const threadOf = (i: InboxItem): string =>
  i.kind === "review"
    ? (i.conversation?.root ?? i.id)
    : i.kind === "news"
      ? i.id
      : i.root;

/** An agent that waits for an answer goes no further: that is said before anything else of its conversation. */
const waits = (i: InboxItem): boolean => i.kind === "ask" || i.kind === "login";

/** What needs me, each conversation once: its question, else the newest thing about it. */
export function needsOf(items: readonly InboxItem[]): InboxItem[] {
  const seen = new Set<string>();
  const asked = new Set(items.filter(waits).map(threadOf));
  return items.filter(
    (i) =>
      i.hot &&
      (waits(i) || !asked.has(threadOf(i))) &&
      !seen.has(threadOf(i)) &&
      !!seen.add(threadOf(i)),
  );
}

export function homeList(
  items: readonly InboxItem[],
  recent: readonly Recent[],
): HomeList {
  const needs = needsOf(items);
  const taken = new Set(needs.map(threadOf));
  const rest = recent.filter((r) => !taken.has(r.root));
  return {
    needs,
    working: rest.filter((r) => WORKING.has(r.standing)),
    done: rest.filter((r) => !WORKING.has(r.standing)),
  };
}
