// src/chat/access.ts -- who may read a channel: closing it to a few people, adding and
// removing them, opening it again. Over the board's own grants (`/grants`), nothing
// of ours: a grant says which principals may do what at a channel pattern, and the
// pattern `team/` covers the channel `team` and everything under it.
//
// A board starts open (every signed-in person may read, post, react and label
// everywhere). A PRIVATE channel is two grants made together, the maker first so
// that closing it cannot shut its maker out: the people who may (me), and
// `everyone` at none. Anyone added after that is one more grant at the same pattern.
//
// Plain TypeScript, no React, an injected api (access.test.ts).

import { codeOf, statusOf } from "../api/failure.ts";
import type { Grant, GrantInput, Principal } from "../api/answers.ts";
import type { Api } from "../api/api.ts";

/** One person's reading right at a channel: through which grant, and whether that grant names others too. */
interface Member {
  userId: string;
  grantId: string;
  shared: boolean;
}

/** What the grants say about one channel (`channelRule`). */
export interface ChannelRule {
  /** The most specific pattern that reaches the channel, or null when only the board's default does. */
  pattern: string | null;
  /** Everyone may read it. */
  open: boolean;
  private: boolean;
  /** The pattern is this channel's own to change (a parent's is the parent's). */
  own: boolean;
  members: Member[];
  /** The grants that give `everyone` nothing. */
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
 * the board's own default), and from it: `open` (everyone may read it), the `members` (the people with a grant
 * there that lets them read: {userId, grantId, shared}, `shared` when the grant also names others), the
 * `locks` (grants that give `everyone` nothing) and the `grants` at that pattern.
 */
export function channelRule(
  grants: readonly Grant[] | null | undefined,
  channel: string,
): ChannelRule {
  const patterns = new Set<string>();
  for (const g of grants || [])
    for (const p of Object.keys(g.can || {}))
      if (p !== "*" && covers(p, channel)) patterns.add(p);
  const pattern = [...patterns].sort((a, b) => b.length - a.length)[0] || null;
  if (!pattern)
    return {
      pattern: null,
      open: true,
      private: false,
      own: false,
      members: [],
      locks: [],
      grants: [],
    };
  const here = (grants || []).filter((g) => verbsAt(g, pattern) !== null);
  const members: Member[] = [];
  const locks: string[] = [];
  let open = false;
  for (const g of here) {
    const v = verbsAt(g, pattern);
    for (const p of g.principals || []) {
      if (p.kind === "user" && mayRead(v))
        members.push({
          userId: p.userId,
          grantId: g.id,
          shared: g.principals.length > 1,
        });
      else if ((p.kind === "everyone" || p.kind === "all-users") && mayRead(v))
        open = true;
      else if (p.kind === "everyone" && Array.isArray(v) && v.length === 0)
        locks.push(g.id);
    }
  }
  // A pattern that is the channel's own (`team/`, or `team`) is this channel's to change; a parent's is the parent's.
  const own = pattern === patternOf(channel) || pattern === channel;
  return { pattern, open, private: !open, own, members, locks, grants: here };
}

// ---- the writes -------------------------------------------------------------------------

/** Closing a channel: me first (so it cannot shut me out), then everyone at none. One batch, all or none. */
export const closeBatch = (channel: string, me: unknown): GrantInput[] => [
  { principals: [userPrincipal(me)], can: { [patternOf(channel)]: "all" } },
  { principals: [{ kind: "everyone" }], can: { [patternOf(channel)]: [] } },
];

/** One more person who may read a private channel. */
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
    close: (channel: string) =>
      api.createGrants(board, closeBatch(channel, me)),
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
      const own = rule.grants.filter((g) => Object.keys(g.can).length === 1);
      const byId = new Map(own.map((g) => [g.id, g]));
      for (const id of rule.locks)
        if (byId.has(id)) await api.removeGrant(board, id);
      for (const m of rule.members) {
        const g = byId.get(m.grantId);
        if (g && g.principals.length === 1 && g.principals[0]?.kind === "user")
          await api.removeGrant(board, m.grantId);
      }
    },
  };
}
