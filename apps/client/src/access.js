// src/access.js -- who may read a channel: closing it to a few people, adding and
// removing them, opening it again. Over the board's own grants (`/grants`), nothing
// of ours: a grant says which principals may do what at a channel pattern, and the
// pattern `team/` covers the channel `team` and everything under it.
//
// A board starts open (every signed-in person may read, post, react and label
// everywhere). A PRIVATE channel is two grants made together, the maker first so
// that closing it cannot shut its maker out: the people who may (me), and
// `everyone` at none. Anyone added after that is one more grant at the same pattern.
//
// Plain JavaScript, no React, an injected api (access.test.js).

const MEMBER_CAN = ['read', 'post', 'react', 'label'];
const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

/** The pattern a channel's own grants are written at: `team` is `team/`. */
export const patternOf = (channel) => `${channel}/`;

/** Does a grant pattern reach a channel? `*` all of them, `team/` the channel and its subtree, else exactly. */
export function covers(pattern, channel) {
  if (pattern === '*') return true;
  if (pattern.endsWith('/')) {
    const head = pattern.slice(0, -1);
    return channel === head || channel.startsWith(pattern);
  }
  return pattern === channel;
}

/** The levels a grant's `can` gives at one pattern: 'all' or a list of verbs. */
const verbsAt = (grant, pattern) => {
  const v = grant.can && grant.can[pattern];
  if (v === 'all') return 'all';
  return Array.isArray(v) ? v : null;
};
const mayRead = (v) => v === 'all' || (Array.isArray(v) && v.includes('read'));

/** A login as a board user principal (logins are not case sensitive; the board holds them lower case). */
export const userPrincipal = (login) => ({ kind: 'user', userId: String(login || '').trim().replace(/^@/, '').toLowerCase() });

/** Is this a name the board could hold as a person? Said before anything is sent. */
export const isLogin = (text) => LOGIN.test(String(text || '').trim().replace(/^@/, '').toLowerCase());

/**
 * What the grants say about one channel: the most specific pattern of them that reaches it (not `*`, which is
 * the board's own default), and from it: `open` (everyone may read it), the `members` (the people with a grant
 * there that lets them read: {userId, grantId, shared}, `shared` when the grant also names others), the
 * `locks` (grants that give `everyone` nothing) and the `grants` at that pattern.
 */
export function channelRule(grants, channel) {
  const patterns = new Set();
  for (const g of grants || []) for (const p of Object.keys(g.can || {})) if (p !== '*' && covers(p, channel)) patterns.add(p);
  const pattern = [...patterns].sort((a, b) => b.length - a.length)[0] || null;
  if (!pattern) return { pattern: null, open: true, private: false, own: false, members: [], locks: [], grants: [] };
  const here = (grants || []).filter((g) => verbsAt(g, pattern) !== null);
  const members = [];
  const locks = [];
  let open = false;
  for (const g of here) {
    const v = verbsAt(g, pattern);
    for (const p of g.principals || []) {
      if (p.kind === 'user' && mayRead(v)) members.push({ userId: p.userId, grantId: g.id, shared: g.principals.length > 1 });
      else if ((p.kind === 'everyone' || p.kind === 'all-users') && mayRead(v)) open = true;
      else if (p.kind === 'everyone' && Array.isArray(v) && v.length === 0) locks.push(g.id);
    }
  }
  // A pattern that is the channel's own (`team/`, or `team`) is this channel's to change; a parent's is the parent's.
  const own = pattern === patternOf(channel) || pattern === channel;
  return { pattern, open, private: !open, own, members, locks, grants: here };
}

// ---- the writes -------------------------------------------------------------------------

/** Closing a channel: me first (so it cannot shut me out), then everyone at none. One batch, all or none. */
export const closeBatch = (channel, me) => [
  { principals: [userPrincipal(me)], can: { [patternOf(channel)]: 'all' } },
  { principals: [{ kind: 'everyone' }], can: { [patternOf(channel)]: [] } },
];

/** One more person who may read a private channel. */
export const memberGrant = (channel, login) => ({ principals: [userPrincipal(login)], can: { [patternOf(channel)]: MEMBER_CAN } });

/** One person can be seen once in a list, whatever grants they come through. */
export function peopleOf(rule, me) {
  const seen = new Map();
  for (const m of rule.members) {
    const id = String(m.userId || '').toLowerCase();
    if (!seen.has(id)) seen.set(id, { login: id, grantIds: [], shared: false, me: id === String(me || '').toLowerCase() });
    const p = seen.get(id);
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
export function createAccess({ api, board, me }) {
  const rescue = async (call, fallback) => {
    try {
      return await call();
    } catch (e) {
      if (e && (e.status === 403 || e.code === 'forbidden')) return fallback;
      throw e;
    }
  };
  return {
    async load(channel) {
      const ex = await api.explain(board, channel);
      const can = Array.isArray(ex.can) ? ex.can : [];
      const manage = can.includes('manage');
      const listing = manage ? await rescue(() => api.grants(board), null) : null;
      const rule = listing ? channelRule(listing.grants, channel) : null;
      return { can, manage, rule, people: rule ? peopleOf(rule, me) : [], listed: !!listing };
    },
    close: (channel) => api.createGrants(board, closeBatch(channel, me)),
    add(channel, login) {
      if (!isLogin(login)) {
        const e = new Error('not a name');
        e.code = 'bad_name';
        return Promise.reject(e);
      }
      return api.createGrant(board, memberGrant(channel, login));
    },
    // A grant of one person is taken back whole; one that names several loses just this person.
    async remove(rule, login) {
      const id = String(login).toLowerCase();
      if (id === String(me || '').toLowerCase()) {
        const e = new Error('not yourself');
        e.code = 'grant_lockout';
        throw e;
      }
      for (const m of rule.members.filter((x) => String(x.userId).toLowerCase() === id)) {
        const g = rule.grants.find((x) => x.id === m.grantId);
        if (!g) continue;
        if (g.principals.length === 1) await api.removeGrant(board, g.id);
        else await api.updateGrant(board, g.id, { remove: g.principals.filter((p) => p.kind === 'user' && String(p.userId).toLowerCase() === id) });
      }
    },
    // Opening it again: the lock first (so nobody is shut out half way), then the people.
    async open(rule) {
      const own = rule.grants.filter((g) => Object.keys(g.can).length === 1);
      const byId = new Map(own.map((g) => [g.id, g]));
      for (const id of rule.locks) if (byId.has(id)) await api.removeGrant(board, id);
      for (const m of rule.members) if (byId.has(m.grantId) && byId.get(m.grantId).principals.length === 1 && byId.get(m.grantId).principals[0].kind === 'user') await api.removeGrant(board, m.grantId);
    },
  };
}
