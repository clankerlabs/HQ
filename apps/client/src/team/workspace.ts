// src/team/workspace.ts -- the workspace's repositories as the Team screen shows them,
// the times the screens read, and where each page of a board is.
//
// Plain TypeScript (workspace.test.ts).  Nothing here invents a fact: a
// repository's head is the one gateway holds, an agent's checkout is what its
// heartbeat reported.

import type { WorkspaceState } from "../api/answers.ts";

/** One agent's checkout of a repository, as the Team screen shows it. */
interface RepoAgentView {
  id: string;
  online: boolean;
  head: string | null;
  headShort: string;
  behind: boolean;
  dirty: boolean;
  status: string | null;
  detail: string | null;
}

/** A repository with its head and the agents that report on it. */
export interface RepoView {
  name: string;
  url: string | undefined;
  branch: string | undefined;
  head: string | null;
  headShort: string;
  headBy: string | null;
  headAt: number | null;
  agents: RepoAgentView[];
}

/** A board path read back. */
interface ParsedBoardPath {
  board: string;
  channel: string | null;
  page: string | null;
}

/** What a board address can carry. */
export interface BoardPathOptions {
  channel?: string | null;
  thread?: string | null;
  page?: string | null;
  q?: string | null;
  of?: string | null;
}

/** `alice.pod-ce` -> `alice`; an agent id is `<login>` or `<login>.<label>`. */
function loginOf(agentId?: unknown): string {
  const s = String(agentId || "");
  const dot = s.indexOf(".");
  return dot === -1 ? s : s.slice(0, dot);
}

function labelOf(agentId?: unknown): string | null {
  const s = String(agentId || "");
  const dot = s.indexOf(".");
  return dot === -1 ? null : s.slice(dot + 1);
}

/** `plural(1, 'step')` -> "1 step", `plural(3, 'step')` -> "3 steps". */
function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "45s", "2m", "1h", "1h 5m". */
function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return m % 60
    ? `${Math.floor(m / 60)}h ${m % 60}m`
    : `${Math.floor(m / 60)}h`;
}

/** "just now", "5m ago", "3h ago", "2d ago" -- or "" for no time. */
function ago(now: number | string, ts?: number | string | null): string {
  if (!ts) return "";
  const s = Math.max(0, Math.round((Number(now) - Number(ts)) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** "in 5m", "in 3h" -- how long until `ts`; "now" once it has passed. */
function until(now: number | string, ts?: number | string | null): string {
  const s = Math.round((Number(ts) - Number(now)) / 1000);
  if (!ts || s <= 0) return "now";
  if (s < 3600) return `in ${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `in ${Math.round(s / 3600)}h`;
  return `in ${Math.round(s / 86400)}d`;
}

const short = (sha?: unknown): string => (sha ? String(sha).slice(0, 7) : "");

/**
 * The repositories of a workspace, each with its head and the agents that
 * report on it (online first).
 */
function reposOf(state?: WorkspaceState | null): RepoView[] {
  if (!state) return [];
  const agents = Array.isArray(state.agents) ? state.agents : [];
  return (Array.isArray(state.repos) ? state.repos : []).map((r) => ({
    name: r.name,
    url: r.url,
    branch: r.branch,
    head: r.head || null,
    headShort: short(r.head),
    headBy: r.head_by || null,
    headAt: r.head_at || null,
    agents: agents
      .flatMap((a): RepoAgentView[] => {
        const local = a.repos && a.repos[r.name];
        if (!local) return [];
        return [
          {
            id: a.id,
            online: !!a.online,
            head: local.head || null,
            headShort: short(local.head),
            behind: !!(local.head && r.head && local.head !== r.head),
            dirty: !!local.dirty,
            status: local.status || null,
            detail: local.detail || null,
          },
        ];
      })
      .sort(
        (x, y) =>
          Number(y.online) - Number(x.online) || x.id.localeCompare(y.id),
      ),
  }));
}

// ---- where things are --------------------------------------------------------
//
// A board's pages live under `/boards/<board>` (NEVER `/b/...`: that prefix is
// the boards' API, which the app's worker forwards). The one place that spells
// an address, and the one that reads it back.

const BOARD_ROOT = "/boards";
const segs = (path: unknown): string =>
  String(path).split("/").map(encodeURIComponent).join("/");

/**
 * `/boards/<board>`; a channel is `/c/<its path>` under it (`?thread=<root>`
 * opens a thread beside it), `page` is `inbox`, `tasks`, `search` (`?q=`) or `access`
 * (a channel's settings: `of` is the channel, `?of=`).
 */
function boardPath(
  board: string,
  {
    channel = null,
    thread = null,
    page = null,
    q = null,
    of = null,
  }: BoardPathOptions = {},
): string {
  const base = `${BOARD_ROOT}/${encodeURIComponent(board)}`;
  if (channel)
    return `${base}/c/${segs(channel)}${thread ? `?thread=${encodeURIComponent(thread)}` : ""}`;
  if (page)
    return `${base}/${page}${q ? `?q=${encodeURIComponent(q)}` : of ? `?of=${encodeURIComponent(of)}` : ""}`;
  return base;
}

/** A pathname read back: {board, channel, page}, each null when it is not there; null off the boards. */
function parseBoardPath(pathname?: unknown): ParsedBoardPath | null {
  const m = /^\/boards\/([^/]+)(?:\/(.*))?$/.exec(String(pathname || ""));
  if (!m) return null;
  let board: string;
  let rest: string;
  try {
    board = decodeURIComponent(m[1] ?? "");
    rest = decodeURIComponent(m[2] || "").replace(/\/+$/, "");
  } catch {
    return null;
  }
  if (rest.startsWith("c/"))
    return { board, channel: rest.slice(2) || null, page: null };
  return { board, channel: null, page: rest || null };
}

/** A channel's path as someone typed its name: lower case, `#` and spaces dropped; null when it cannot be one. */
function channelPathOf(name?: unknown): string | null {
  const path = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/^#/, "")
    .replace(/\s+/g, "-")
    .replace(/^\/+|\/+$/g, "");
  return /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/.test(path) &&
    path.length <= 200
    ? path
    : null;
}

/** A board's name as someone typed it, or null: lower-case letters, digits and dashes. */
function boardNameOf(name?: unknown): string | null {
  const n = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(n) ? n : null;
}

/** An ISO time (a message's `createdAt`) or a number, as milliseconds; 0 for none. */
const ms = (ts?: number | string | null): number =>
  typeof ts === "number" ? ts : ts ? Date.parse(ts) || 0 : 0;

export {
  loginOf,
  labelOf,
  ago,
  until,
  short,
  reposOf,
  plural,
  duration,
  boardPath,
  parseBoardPath,
  channelPathOf,
  boardNameOf,
  ms,
};
