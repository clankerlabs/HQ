// src/team/activity.ts -- the workspace's feed (gateway GET /activity) as lines a
// person reads: who did what, where, with which files. Pure: no React.
//
// describe(event, { name, me }) -> { id, at, who, icon, text, detail, files, state, link? }
//   name(id) -> how an agent or a person reads (store.nameOf)
//   icon: 'run' | 'done' | 'failed' | 'push' | 'repo' | 'agent' | 'review'
//   link: the app's own address of what the line is about (a review's page); none for a run,
//         whose conversation stays on the board

import { ownerOf, isAgent } from "../chat/chat-store.ts";
import { duration, plural, short } from "./workspace.ts";
import { agentName } from "./overview.ts";
import { reviewPath } from "../review/review.ts";
import type { ActivityData, ActivityEvent } from "../api/answers.ts";

/** What a feed line is about, as the icon says it. */
type FeedIcon =
  | "run"
  | "done"
  | "failed"
  | "push"
  | "repo"
  | "agent"
  | "review";

/** One line of the feed, as a person reads it. */
export interface FeedLine {
  id: number;
  at: number | string;
  who?: string | null;
  icon: FeedIcon;
  text: string;
  detail: string | null;
  files: string[];
  state: string | null;
  /** The app's own address of what the line is about (a review's page). */
  link?: string;
}

/** How a line names people: `name` is how an agent or a person reads (`store.nameOf`), `me` my login. */
export interface DescribeOptions {
  name?: (id: string) => string;
  me?: string | null;
}

// What a person reads for a decision on a review, or its new state.
const DECIDED: Readonly<Record<string, string | undefined>> = {
  approved: "approved",
  changes_requested: "asked for changes on",
  closed: "closed",
  open: "reopened",
};

export function describe(
  ev: ActivityEvent,
  { name = (id: string) => id, me = null }: DescribeOptions = {},
): FeedLine | null {
  const d: ActivityData = (ev && ev.data) || {};
  const base: Pick<
    FeedLine,
    "id" | "at" | "who" | "files" | "state" | "detail"
  > = {
    id: ev.seq,
    at: ev.ts,
    who: d.agent || d.by || null,
    files: [],
    state: null,
    detail: null,
  };
  // An agent reads the way the Overview names it ("Your Claude Code", "ada's …"), one tap away.
  const whose = (id: string | null | undefined): string =>
    typeof id === "string" && isAgent(id)
      ? agentName(id, { name, me })
      : id === me
        ? "you"
        : String(id);
  // At the start of a line.
  const who = (id: string | null | undefined): string =>
    whose(id) === "you" ? "You" : whose(id);
  switch (ev.type) {
    case "agent.activity": {
      // Where it ran, as the runner says it: its own channel, or a thread of the board.
      const where = d.where || "a board thread";
      const asked =
        d.asked_by && d.asked_by !== ownerOf(d.agent)
          ? ` for ${d.asked_by === me ? "you" : d.asked_by}`
          : "";
      if (d.kind === "run.started") {
        return {
          ...base,
          icon: "run",
          state: "running",
          text: `${whose(d.agent)} started work in ${where}${asked}`,
        };
      }
      const steps: NonNullable<ActivityData["steps"]> = Array.isArray(d.steps)
        ? d.steps
        : [];
      const failed = steps.filter((s) => s.status === "failed").length;
      const verb =
        d.state === "failed"
          ? "failed"
          : d.state === "cancelled"
            ? "stopped"
            : "finished";
      const parts = [
        duration(Number(d.duration_ms)),
        plural(steps.length, "step"),
      ];
      if (failed) parts.push(`${failed} failed`);
      return {
        ...base,
        icon: d.state === "failed" ? "failed" : "done",
        state: d.state || "done",
        text: `${whose(d.agent)} ${verb} in ${where}${asked}`,
        detail: [
          parts.join(" · "),
          ...steps
            .slice(-5)
            .map((s) => `${s.status === "failed" ? "✕" : "›"} ${s.title}`),
        ].join("\n"),
        files: Array.isArray(d.files) ? d.files : [],
      };
    }
    case "agent.state": {
      const repos = Array.isArray(d.repos) ? d.repos : [];
      return {
        ...base,
        icon: "repo",
        text: `${whose(d.agent)}: ${repos.map((r) => `${r.repo} ${r.status}${r.detail ? ` (${r.detail})` : ""}`).join(", ")}`,
      };
    }
    case "agent.joined":
      return { ...base, icon: "agent", text: `${whose(d.agent)} joined` };
    case "agent.left":
      return { ...base, icon: "agent", text: `${whose(d.agent)} left` };
    case "head":
      return {
        ...base,
        who: d.agent,
        icon: "push",
        text: `${whose(d.agent)} sent work to ${d.repo}${d.branch ? ` (${d.branch})` : ""}`,
        detail: [short(d.sha), d.message].filter(Boolean).join(" ") || null,
      };
    case "repo.added":
      return {
        ...base,
        icon: "repo",
        text: `${d.name} was added (${d.branch || "main"})`,
      };
    case "repo.removed":
      return { ...base, icon: "repo", text: `${d.name} was removed` };
    // Reviews (gateway's src/workspace/reviews.ts): each line opens the review.
    case "review.opened": {
      const by = d.author_agent || d.author || null;
      return {
        ...base,
        who: by,
        icon: "review",
        link: reviewPath(d.review),
        text: `${who(by)} asked for a review: ${d.title || "a change"}${d.repo ? ` (${d.repo})` : ""}`,
        detail: `${plural(Number(d.files) || 0, "file")} +${Number(d.added) || 0} −${Number(d.removed) || 0}`,
      };
    }
    case "review.revised":
      return {
        ...base,
        icon: "review",
        link: reviewPath(d.review),
        text: `${who(d.by)} added revision ${Number(d.revision) || "?"} to a review`,
        detail: [
          short(d.head),
          `${plural(Number(d.files) || 0, "file")} +${Number(d.added) || 0} −${Number(d.removed) || 0}`,
        ]
          .filter(Boolean)
          .join(" · "),
      };
    case "review.commented":
      if (typeof d.resolved === "boolean")
        return {
          ...base,
          icon: "review",
          link: reviewPath(d.review),
          text: `${who(d.by)} ${d.resolved ? "resolved" : "opened again"} a comment on a review`,
        };
      return {
        ...base,
        icon: "review",
        link: reviewPath(d.review),
        text: `${who(d.by)} left ${plural(Number(d.comments) || 0, "comment")} on a review`,
      };
    case "review.state": {
      // What this person decided; the review's state is what everyone's decisions come to.
      const said = DECIDED[d.decision ?? d.state ?? ""];
      return said && d.state
        ? {
            ...base,
            icon: "review",
            link: reviewPath(d.review),
            state: d.state,
            text: `${who(d.by)} ${said} a review`,
          }
        : null;
    }
    default:
      return null;
  }
}

// What a person opens the feed for: what agents did, what was pushed and what happened to reviews. The rest -- joins, repository status -- is coordination, asked
// of the gateway (`GET /activity?types=`) only when the person wants it, so a
// type the gateway adds later is hidden by default, and paging stays honest.
export const HEADLINE_TYPES =
  "agent.activity,head,review.opened,review.revised,review.commented,review.state";

/** The feed's lines, newest first, the unreadable ones dropped. */
export function feed(
  events: readonly ActivityEvent[] | null | undefined,
  opts?: DescribeOptions,
): FeedLine[] {
  return (events || []).flatMap((e) => {
    const line = describe(e, opts);
    return line ? [line] : [];
  });
}

/** A row of a list of files: one file, or a folder (with the files under it) that opens. */
export type FileRow<T> =
  | { file: T; folder?: undefined; items?: undefined }
  | { folder: string; items: T[]; file?: undefined };

const defaultPath = (x: unknown): unknown =>
  typeof x === "string"
    ? x
    : x !== null && typeof x === "object" && "path" in x
      ? x.path
      : undefined;

/**
 * A list of files as rows: each file on its own, except that a top-level folder
 * holding more than `limit` of them is ONE row (`{folder, items}`) that opens.
 * 500 files under `.pnpm-store/` are one row with the count, not 500 lines.
 * `items` are paths or objects; `path(item)` says where each lives (default: the
 * item itself, or its `path`).  Order is kept: a folder stands where its first
 * file stood.
 */
export function groupByFolder<T>(
  items: readonly T[],
  {
    limit = 5,
    path = defaultPath,
  }: { limit?: number; path?: (item: T) => unknown } = {},
): FileRow<T>[] {
  const top = (item: T): string | null => {
    const p = String(path(item) || "");
    const i = p.indexOf("/");
    return i > 0 ? p.slice(0, i) : null;
  };
  const counts = new Map<string, number>();
  for (const item of items) {
    const t = top(item);
    if (t) counts.set(t, (counts.get(t) || 0) + 1);
  }
  const out: FileRow<T>[] = [];
  const folders = new Map<
    string,
    { folder: string; items: T[]; file?: undefined }
  >();
  for (const item of items) {
    const t = top(item);
    if (!t || (counts.get(t) || 0) <= limit) {
      out.push({ file: item });
      continue;
    }
    let row = folders.get(t);
    if (!row) {
      row = { folder: t, items: [] };
      folders.set(t, row);
      out.push(row);
    }
    row.items.push(item);
  }
  return out;
}

/**
 * A feed line's files as rows (`groupByFolder`), read inside their repository:
 * `repo/` in front of each path (the line's `repo`, else the folder every file
 * shares) is not a folder of its own, so `web/` with 500 files under
 * `web/.pnpm-store/` is one row `web/.pnpm-store`, not one row `web`.
 */
export function foldFiles(
  files: unknown,
  repo: string | null = null,
): FileRow<string>[] {
  const list: string[] = Array.isArray(files)
    ? files.filter((f): f is string => typeof f === "string")
    : [];
  let prefix = repo ? `${repo}/` : "";
  const head = list[0];
  if (!prefix && head !== undefined && list.every((f) => f.includes("/"))) {
    const first = head.slice(0, head.indexOf("/") + 1);
    if (list.every((f) => f.startsWith(first))) prefix = first;
  }
  const rows = groupByFolder(list, {
    path: (f) => (prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f),
  });
  return rows.map(
    (r): FileRow<string> =>
      r.folder ? { folder: `${prefix}${r.folder}`, items: r.items } : r,
  );
}
