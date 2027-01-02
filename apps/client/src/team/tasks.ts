// src/team/tasks.ts -- a board's tasks as the Tasks screen shows them.
//
// A task is a thread with a state (the board's own protocol): `waiting` (it
// needs other tasks first), `ready`, `claimed` (someone holds it for a while),
// `blocked`, `completed`, `failed` or `canceled`. Its root message carries
// `task: {state, owner, for, epoch, claim: {actor, until}, needs, result,
// reason}`. Taking one is a LEASE: the answer gives {epoch, token, until}, the
// token shows once, and finishing, giving back or renewing sends it back, or is
// refused (`claim_lost`). So the app keeps the claims it made in this tab
// (session storage, like a draft) and nowhere else.
//
// Plain TypeScript, no React, an injected api and storage (tasks.test.ts).

import { codeOf } from "../api/failure.ts";
import type { Claim, Message, TaskInfo, TaskRoot } from "../api/answers.ts";
import type { Api } from "../api/api.ts";

export type { TaskRoot };

/** A message as it may be offered to `isTask`: any message, or a bare id and text. */
export type MaybeTask = Pick<Message, "id"> & Partial<Message>;

/** What a task's buttons are. */
type TaskAction = "take" | "finish" | "giveBack" | "lost" | "ask" | "skip";

/** One task as a row of the Tasks screen. */
export interface TaskRow {
  id: string;
  /** HQ made it itself: a release worth taking. */
  suggested: boolean;
  channel: string;
  title: string;
  state: string;
  mine: boolean;
  holder: string | null;
  until: string | null | undefined;
  owner: string | null;
  forMe: boolean;
  needs: number;
  result: string | null;
  reason: string | null;
  held: Claim | null;
  actions: TaskAction[];
}

/** The two lists of Team's tasks: `open` holds mine too, which come first. */
export type TaskView = "open" | "done";

/** What a claims store answers for one board. */
export interface BoardClaims {
  get(id: string, epoch: number | undefined, now?: number): Claim | null;
  set(id: string, claim: Claim): void;
  drop(id: string): void;
}

/** The tab's session storage, or what stands in for it. */
export interface ClaimStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The calls the task actions make (src/api/api.ts). */
export type TaskApi = Pick<
  Api,
  | "claimTask"
  | "completeTask"
  | "failTask"
  | "cancelTask"
  | "releaseTask"
  | "createTask"
>;

/** The read `loadTasks` makes (src/api/api.ts). */
export interface TasksApi {
  tasks(
    board: string,
    opts: {
      state?: string | null;
      label?: string;
      after?: string | null;
      limit?: number;
    },
  ): Promise<
    | {
        tasks?: readonly { message?: TaskRoot | null }[];
        cursor?: string | null;
      }
    | null
    | undefined
  >;
}

const OPEN = new Set(["waiting", "ready", "claimed", "blocked"]);
const DONE = new Set(["completed", "failed", "canceled"]);
// How long a taken task stays mine without a word: an hour (the board allows 30 s to 1 h).
export const LEASE_SECONDS = 3600;
// Every page is this many tasks; the board lists them oldest first.
const PAGE = 100;
const MAX_PAGES = 20;
const PREFIX = "clanker-claims:";

/** A task's root message: it carries `task`. A deleted root is not one any more. */
export const isTask = (m: MaybeTask | null | undefined): m is TaskRoot =>
  !!(m && m.task && typeof m.task === "object" && !m.deleted);

/** Is a claim's lease over at `now`? */
const lapsed = (claim: TaskInfo["claim"] | undefined, now: number): boolean =>
  !!(claim && claim.until && Date.parse(claim.until) <= now);

/**
 * The state a person is told: a claimed task whose lease has run out is free for anyone, whatever the
 * board has recorded yet (it appends the fact when its timer fires, or with the next claim).
 */
export function stateOf(m: TaskRoot, now: number): string {
  const t = m.task;
  if (t.state === "claimed" && lapsed(t.claim, now)) return "ready";
  return t.state;
}

const isOpen = (m: TaskRoot, now: number): boolean => OPEN.has(stateOf(m, now));
const isDone = (m: TaskRoot, now: number): boolean => DONE.has(stateOf(m, now));

/** The first line of a task's text, as the screen's title. */
export function titleOf(m: { text?: string | null }): string {
  const line =
    String(m.text || "")
      .split("\n")
      .find((l) => l.trim()) || "";
  return line
    .replace(/^[#>*\-\s]+/, "")
    .trim()
    .slice(0, 140);
}

// ---- what a task shows, and what its person may do --------------------------------

/**
 * One task as a row: {id, channel, title, state, mine, holder, until, owner, needs, result, reason, held,
 * actions}. `me` is my board actor (`gateway:user:ada`); `held` is the claim I still have the token of.
 * `actions` is what the buttons are: `take`, `finish`, `giveBack`, and `lost` (I hold it by the board's
 * record but this tab lost the token: it frees itself when the lease ends). `ask` hands it to my agent, where I have
 * one. One HQ suggested itself (a release, gateway's src/release-checks.js) is answered instead of taken: `ask`, or
 * `skip`, which declines it.
 */
export function rowOf(
  m: TaskRoot,
  {
    me,
    claims,
    now,
    agent = false,
  }: {
    me?: string | null;
    claims?: Pick<BoardClaims, "get"> | null;
    now: number;
    agent?: boolean;
  },
): TaskRow {
  const t = m.task;
  const state = stateOf(m, now);
  const claim = state === "claimed" ? t.claim : null;
  const mine = !!(claim && me && claim.actor === me);
  const held = mine && claims ? claims.get(m.id, t.epoch, now) : null;
  const actions: TaskAction[] = [];
  const suggested = m.labels?.suggestion === "release";
  if (state === "ready") {
    if (agent) actions.push("ask");
    if (!agent || !suggested) actions.push("take");
    if (suggested) actions.push("skip");
  }
  if (mine && held) actions.push("finish", "giveBack");
  else if (mine) actions.push("lost");
  return {
    id: m.id,
    suggested,
    channel: m.channel,
    title: titleOf(m),
    state,
    mine,
    holder: claim ? claim.actor : null,
    until: claim ? claim.until : null,
    owner: t.owner || null,
    forMe: !!(me && t.for === me),
    needs: Array.isArray(t.needs) ? t.needs.length : 0,
    result: t.result || null,
    reason: t.reason || null,
    held,
    actions,
  };
}

/**
 * Is this task mine to do: I hold it (a lapsed lease is not holding), or it was handed to me. Its `owner` is
 * whoever made it, which is not the same: making a task does not put it on you.
 */
function isMine(
  m: TaskRoot,
  me: string | null | undefined,
  now: number,
): boolean {
  const t = m.task;
  if (!me) return false;
  return (
    t.for === me ||
    (stateOf(m, now) === "claimed" && !!t.claim && t.claim.actor === me)
  );
}

const byAge = (a: TaskRoot, b: TaskRoot): number =>
  (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);

/**
 * The tasks of a board in `messages` (the store's), for a view: `open` (mine first, then oldest first, the order they
 * are taken in) or `done` (newest first).
 */
export function listFor(
  messages: Readonly<Record<string, MaybeTask | undefined>>,
  view: TaskView,
  { me, now }: { me?: string | null; now: number },
): TaskRoot[] {
  const all = Object.values(messages).filter(isTask);
  if (view === "done")
    return all.filter((m) => isDone(m, now)).sort((a, b) => byAge(b, a));
  return all
    .filter((m) => isOpen(m, now))
    .sort(
      (a, b) =>
        Number(isMine(b, me, now)) - Number(isMine(a, me, now)) || byAge(a, b),
    );
}

// ---- the claims this tab holds --------------------------------------------------------

/**
 * The claims made from this tab, by board and task: {epoch, token, until}. In memory and in the tab's
 * session storage (a reload keeps them, closing the tab drops them), never anywhere else. A claim whose
 * epoch is not the task's current one, or whose lease is over, is not held.
 */
export function createClaims(storage?: ClaimStorage | null): {
  at(board: string): BoardClaims;
} {
  const memory = new Map<string, Record<string, Claim | undefined>>();
  const key = (board: string): string => `${PREFIX}${board}`;
  const read = (board: string): Record<string, Claim | undefined> => {
    const known = memory.get(board);
    if (known) return known;
    let all: Record<string, Claim | undefined> = {};
    try {
      const raw = storage && storage.getItem(key(board));
      const parsed = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === "object") all = parsed;
    } catch {
      all = {};
    }
    memory.set(board, all);
    return all;
  };
  const write = (board: string, all: Record<string, Claim | undefined>) => {
    memory.set(board, all);
    try {
      if (!storage) return;
      if (Object.keys(all).length)
        storage.setItem(key(board), JSON.stringify(all));
      else storage.removeItem(key(board));
    } catch {
      /* full or refused: this page still holds them */
    }
  };
  return {
    // `at(board)` returns the view for one board, so a screen holds no board name of its own.
    at(board: string): BoardClaims {
      return {
        get: (
          id: string,
          epoch: number | undefined,
          now: number = Date.now(),
        ) => {
          const c = read(board)[id];
          if (
            !c ||
            c.epoch !== epoch ||
            (c.until && Date.parse(c.until) <= now)
          )
            return null;
          return c;
        },
        set: (id: string, claim: Claim) =>
          write(
            board,
            Object.assign({}, read(board), {
              [id]: {
                epoch: claim.epoch,
                token: claim.token,
                until: claim.until,
              },
            }),
          ),
        drop: (id: string) => {
          const all = Object.assign({}, read(board));
          if (!(id in all)) return;
          delete all[id];
          write(board, all);
        },
      };
    },
  };
}

/** This tab's session storage, or null where there is none (a private window may refuse it). */
export function tabStorage(): ClaimStorage | null {
  try {
    return globalThis.sessionStorage || null;
  } catch {
    return null;
  }
}

// ---- the actions ---------------------------------------------------------------------------

// Codes after which what this tab holds of a task is no longer a claim.
const CLAIM_GONE = new Set(["claim_lost", "task_finished", "task_claimed"]);

/**
 * The calls a task's buttons make, each answering the root as the board now has it (the caller merges it
 * into the store). `claims` is `createClaims(...).at(board)`. A refusal that says the claim is over drops
 * what this tab held, and is thrown on for the screen to word.
 */
export function createTaskActions({
  api,
  board,
  claims,
  now = Date.now,
}: {
  api: TaskApi;
  board: string;
  claims: BoardClaims;
  now?: () => number;
}) {
  const guard = async <T>(id: string, call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (e) {
      const code = codeOf(e);
      if (code && CLAIM_GONE.has(code)) claims.drop(id);
      throw e;
    }
  };
  const held = (id: string, epoch: number): Claim => {
    const c = claims.get(id, epoch, now());
    if (!c)
      throw Object.assign(new Error("no claim held"), { code: "claim_lost" });
    return c;
  };
  return {
    async take(id: string) {
      const r = await guard(id, () =>
        api.claimTask(board, id, { lease: LEASE_SECONDS }),
      );
      if (r.claim) claims.set(id, r.claim);
      return r.task;
    },
    // `epoch` is the task's own, read off the row being acted on: a claim of an earlier round is nothing.
    async finish(id: string, epoch: number, result?: string) {
      const c = held(id, epoch);
      const r = await guard(id, () => api.completeTask(board, id, c, result));
      claims.drop(id);
      return r.task;
    },
    async fail(id: string, epoch: number, reason?: string) {
      const c = held(id, epoch);
      const r = await guard(id, () => api.failTask(board, id, c, reason));
      claims.drop(id);
      return r.task;
    },
    async giveBack(id: string, epoch: number) {
      const c = held(id, epoch);
      const r = await guard(id, () => api.releaseTask(board, id, c));
      claims.drop(id);
      return r.task;
    },
    async skip(id: string, reason: string) {
      return (await api.cancelTask(board, id, reason)).task;
    },
    // A new task in a channel.
    async create(channel: string, text: string, key?: string) {
      const r = await api.createTask(board, { channel, text, id: key });
      return r.task;
    },
  };
}

/**
 * Every task of a board in one state (or the open ones), read page by page: the board lists them oldest
 * first and `cursor` goes back as `after`. `state` is a state, `all`, or null for the open ones; `label` keeps those with it. At most
 * MAX_PAGES pages, so a board with a long history cannot make one screen read for ever.
 */
export async function loadTasks(
  api: TasksApi,
  board: string,
  { state = null, label }: { state?: string | null; label?: string } = {},
): Promise<TaskRoot[]> {
  const out: TaskRoot[] = [];
  let after: string | null = null;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const r = await api.tasks(board, { state, label, after, limit: PAGE });
    const page = ((r && r.tasks) || []).flatMap((t) =>
      t.message ? [t.message] : [],
    );
    out.push(...page);
    if (page.length < PAGE || !r || !r.cursor || r.cursor === after) break;
    after = r.cursor;
  }
  return out;
}
