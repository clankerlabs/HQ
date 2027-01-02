// src/chat/access.ts -- who may read a channel and who may write in it: one choice of three, and the people it
// names. Over the board's own grants (`/grants`), nothing
// of ours: a grant says which principals may do what at a channel pattern, and the
// pattern `team/` covers the channel `team` and everything under it.
//
// A board starts open (every signed-in person may read, post, react and label
// everywhere). A channel kept to some people is two grants made together, the maker first so
// that it cannot shut its maker out: the people who may (me), and what `everyone` is left with:
// nothing in a PRIVATE channel, reading and reacting in a READ-ONLY one (announcements). Anyone
// added after that is one more grant at the same pattern, and changing between the two changes
// what everyone is left with and leaves the people as they are.
//
// Plain TypeScript, no React, an injected api (access.test.ts).

import { codeOf, statusOf } from "../api/failure.ts";
import type { Can, Grant, GrantInput, Principal } from "../api/answers.ts";
import type { Api } from "../api/api.ts";

/** Who uses a channel: everyone, everyone to read and some to write, or some people only. */
export type Use = "open" | "read_only" | "private";
/** What everyone is left with in a channel kept to some people. */
const LEFT: Readonly<Record<Exclude<Use, "open">, string[]>> = {
  read_only: ["read", "react"],
  private: [],
};

/** One person's right at a channel: through which grant, and whether that grant names others too. */
interface Member {
  userId: string;
  grantId: string;
  shared: boolean;
}

/** What the grants say about one channel (`channelRule`). */
export interface ChannelRule {
  /** The most specific pattern that reaches the channel, or null when only the board's default does. */
  pattern: string | null;
  use: Use;
  /** The pattern is this channel's own to change (a parent's is the parent's). */
  own: boolean;
  members: Member[];
  /** The grants that keep `everyone` from writing. */
  locks: string[];
  /** The grants at that pattern. */
  grants: Grant[];
}

/** One person of a channel's list, however many grants they come through. */
export interface Person {
  login: string;
  grantIds: string[];
  shared: boolean;
  me: boolean;
}

/** What a screen of channel access reads: what I may do, and (to a manager of the board) who may read. */
export interface AccessView {
  can: string[];
  manage: boolean;
  rule: ChannelRule | null;
  people: Person[];
  /** The list of grants was read (it takes managing the board itself). */
  listed: boolean;
}

/** The calls of the board's client that this module makes. */
export type AccessApi = Pick<
  Api,
  | "explain"
  | "grants"
  | "createGrants"
  | "createGrant"
  | "updateGrant"
  | "removeGrant"
>;

/** The levels a grant gives at one pattern: every verb or a list of them. */
type Verbs = "all" | readonly string[] | null;

const MEMBER_CAN = ["read", "post", "react", "label"];
const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

/** The pattern a channel's own grants are written at: `team` is `team/`. */
export const patternOf = (channel: string): string => `${channel}/`;

/** Does a grant pattern reach a channel? `*` all of them, `team/` the channel and its subtree, else exactly. */
export function covers(pattern: string, channel: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("/")) {
    const head = pattern.slice(0, -1);
    return channel === head || channel.startsWith(pattern);
  }
  return pattern === channel;
}

/** The levels a grant's `can` gives at one pattern: 'all' or a list of verbs. */
const verbsAt = (grant: Grant, pattern: string): Verbs => {
  const v = grant.can && grant.can[pattern];
  if (v === "all") return "all";
  return Array.isArray(v) ? v : null;
};
const mayRead = (v: Verbs): boolean =>
  v === "all" || (Array.isArray(v) && v.includes("read"));
const mayWrite = (v: Verbs): boolean =>
  v === "all" || (Array.isArray(v) && v.includes("post"));

/** The pattern of a `can` that decides for a channel: the longest that reaches it. */
const decides = (patterns: readonly string[], channel: string): string | null =>
  patterns
    .filter((p) => covers(p, channel))
    .sort((a, b) =>
      a === "*" ? 1 : b === "*" ? -1 : b.length - a.length,
    )[0] ?? null;

/** May I write in a channel? `can` is what the board says of me (`GET /me`); before it has said, a try is not held back. */
export function writable(can: Can | null, channel: string): boolean {
  if (!can) return true;
  const pattern = decides(Object.keys(can), channel);
  return pattern !== null && mayWrite(can[pattern] ?? null);
}

/** Do I manage a channel? */
export function manages(can: Can | null, channel: string): boolean {
  const verbs = can?.[decides(Object.keys(can), channel) ?? ""] ?? null;
  return verbs === "all" || (Array.isArray(verbs) && verbs.includes("manage"));
}

/** Is there a channel I read and do not write in? */
export const readsOnly = (can: Can | null): boolean =>
  Object.values(can ?? {}).some((v) => mayRead(v) && !mayWrite(v));

/** A login as a board user principal (logins are not case sensitive; the board holds them lower case). */
export const userPrincipal = (login: unknown): Principal => ({
  kind: "user",
  userId: String(login || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase(),
});

/** Is this a name the board could hold as a person? Said before anything is sent. */
export const isLogin = (text: unknown): boolean =>
  LOGIN.test(
    String(text || "")
      .trim()
      .replace(/^@/, "")
      .toLowerCase(),
  );

/**
 * What the grants say about one channel: the most specific pattern of them that reaches it (not `*`, which is
 * the board's own default), and from it: its `use`, the `members` (the people with a grant there that lets them
 * read a private channel, or write in a read-only one: {userId, grantId, shared}, `shared` when the grant also names
 * others), the `locks` (grants that keep `everyone` from writing) and the `grants` at that pattern.
 */
export function channelRule(
  grants: readonly Grant[] | null | undefined,
  channel: string,
): ChannelRule {
  const patterns = new Set<string>();
  for (const g of grants || [])
    for (const p of Object.keys(g.can || {}))
      if (p !== "*" && covers(p, channel)) patterns.add(p);
  const pattern = decides([...patterns], channel);
  if (!pattern)
    return {
      pattern: null,
      use: "open",
      own: false,
      members: [],
      locks: [],
      grants: [],
    };
  const here = (grants || []).filter((g) => verbsAt(g, pattern) !== null);
  const everyones = here.filter((g) =>
    g.principals.some((p) => p.kind === "everyone" || p.kind === "all-users"),
  );
  const may = (ok: (v: Verbs) => boolean): boolean =>
    everyones.some((g) => ok(verbsAt(g, pattern)));
  const use = may(mayWrite) ? "open" : may(mayRead) ? "read_only" : "private";
  const members: Member[] = [];
  const locks: string[] = [];
  for (const g of here) {
    const v = verbsAt(g, pattern);
    for (const p of g.principals || []) {
      if (p.kind === "user" && (use === "read_only" ? mayWrite(v) : mayRead(v)))
        members.push({
          userId: p.userId,
          grantId: g.id,
          shared: g.principals.length > 1,
        });
      else if (p.kind === "everyone" && !mayWrite(v)) locks.push(g.id);
    }
  }
  // A pattern that is the channel's own (`team/`, or `team`) is this channel's to change; a parent's is the parent's.
  const own = pattern === patternOf(channel) || pattern === channel;
  return { pattern, use, own, members, locks, grants: here };
}

// ---- the writes -------------------------------------------------------------------------

/** Keeping a channel to some people: me first (so it cannot shut me out), then what everyone is left with. One batch, all or none. */
export const keepBatch = (
  channel: string,
  me: unknown,
  use: Exclude<Use, "open">,
): GrantInput[] => [
  { principals: [userPrincipal(me)], can: { [patternOf(channel)]: "all" } },
  {
    principals: [{ kind: "everyone" }],
    can: { [patternOf(channel)]: LEFT[use] },
  },
];

/** One more person who reads and writes in a channel kept to some. */
export const memberGrant = (channel: string, login: unknown): GrantInput => ({
  principals: [userPrincipal(login)],
  can: { [patternOf(channel)]: MEMBER_CAN },
});

/** One person can be seen once in a list, whatever grants they come through. */
export function peopleOf(rule: ChannelRule, me: unknown): Person[] {
  const seen = new Map<string, Person>();
  for (const m of rule.members) {
    const id = String(m.userId || "").toLowerCase();
    let p = seen.get(id);
    if (!p) {
      p = {
        login: id,
        grantIds: [],
        shared: false,
        me: id === String(me || "").toLowerCase(),
      };
      seen.set(id, p);
    }
    p.grantIds.push(m.grantId);
    p.shared = p.shared || m.shared;
  }
  return [...seen.values()];
}

/**
 * The calls of a screen over one board. `me` is my login; `can` of explain tells whether I manage the channel.
 * Reading the list of grants takes managing the board itself, so a person who manages only this channel gets
 * `manage` true and `rule` null (the controls are shown, the list is not).
 */
export function createAccess({
  api,
  board,
  me,
}: {
  api: AccessApi;
  board: string;
  me: string | null | undefined;
}) {
  const rescue = async <T>(call: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await call();
    } catch (e) {
      if (statusOf(e) === 403 || codeOf(e) === "forbidden") return fallback;
      throw e;
    }
  };
  return {
    async load(channel: string): Promise<AccessView> {
      const ex = await api.explain(board, channel);
      const can = Array.isArray(ex.can) ? ex.can : [];
      const manage = can.includes("manage");
      const listing = manage
        ? await rescue<{ grants: Grant[] } | null>(
            () => api.grants(board),
            null,
          )
        : null;
      const rule = listing ? channelRule(listing.grants, channel) : null;
      return {
        can,
        manage,
        rule,
        people: rule ? peopleOf(rule, me) : [],
        listed: !!listing,
      };
    },
    /** From open, or with no list to read: the two grants. Between private and read-only: what everyone is left with, in place. */
    async keep(
      channel: string,
      use: Exclude<Use, "open">,
      rule: ChannelRule | null,
    ): Promise<void> {
      const lock = rule?.own
        ? rule.grants.find((g) => g.id === rule.locks[0])
        : null;
      if (!lock || !rule?.pattern)
        await api.createGrants(board, keepBatch(channel, me, use));
      else
        await api.updateGrant(board, lock.id, {
          can: { ...lock.can, [rule.pattern]: LEFT[use] },
        });
    },
    add(channel: string, login: string) {
      if (!isLogin(login))
        return Promise.reject(
          Object.assign(new Error("not a name"), { code: "bad_name" }),
        );
      return api.createGrant(board, memberGrant(channel, login));
    },
    // A grant of one person is taken back whole; one that names several loses just this person.
    async remove(rule: ChannelRule, login: string): Promise<void> {
      const id = String(login).toLowerCase();
      if (id === String(me || "").toLowerCase())
        throw Object.assign(new Error("not yourself"), {
          code: "grant_lockout",
        });
      for (const m of rule.members.filter(
        (x) => String(x.userId).toLowerCase() === id,
      )) {
        const g = rule.grants.find((x) => x.id === m.grantId);
        if (!g) continue;
        if (g.principals.length === 1) await api.removeGrant(board, g.id);
        else
          await api.updateGrant(board, g.id, {
            remove: g.principals.filter(
              (p) => p.kind === "user" && String(p.userId).toLowerCase() === id,
            ),
          });
      }
    },
    // Opening it again: the lock first (so nobody is shut out half way), then the people.
    async open(rule: ChannelRule): Promise<void> {
      const isLock = (g: Grant): boolean => rule.locks.includes(g.id);
      const lockFirst = [...rule.grants].sort(
        (a, b) => Number(isLock(b)) - Number(isLock(a)),
      );
      for (const g of lockFirst) {
        const ours =
          Object.keys(g.can).length === 1 &&
          g.principals.length === 1 &&
          (g.principals[0]?.kind === "user" || isLock(g));
        if (ours) await api.removeGrant(board, g.id);
      }
    },
  };
}
