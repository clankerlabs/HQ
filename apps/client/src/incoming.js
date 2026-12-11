// src/incoming.js -- apps that post into a channel: the app's side of gateway's
// incoming hooks. A hook is a name, a channel and a secret address. Whatever is
// sent to that address becomes a message in the channel, from the hook. The
// address shows ONCE, in the answer that makes the hook; after that only its name,
// its channel and when it was last used are kept in view. A person makes them (the
// one who may post in the channel) and takes back their own.
//
// Hooks post to the workspace's own board only, so a screen asks `applies` before it
// offers them. Plain JavaScript, no React, an injected api (incoming.test.js).

const NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,59}$/;
// The most one channel may have (gateway's HOOKS_PER_CHANNEL), so the form can say so before asking.
export const PER_CHANNEL = 20;

/** Does a hook name pass the gateway's rule: letters, digits, spaces, - and _, up to 60? */
export const validName = (text) => NAME.test(String(text || '').trim());

/** Hooks post to the workspace's own board and no other. */
export const applies = (board, defaultBoard) => !!board && board === defaultBoard;

/** Mine in one channel, oldest first. */
export function hooksFor(hooks, channel) {
  return (hooks || [])
    .filter((h) => h.channel === channel)
    .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
}

/** The calls of the screen over one workspace. */
export function createIncoming({ api, ws }) {
  return {
    async list(channel) {
      const r = await api.hooks(ws);
      return hooksFor(r && r.hooks, channel);
    },
    // Answers the hook with its `url`: show it once, and copy it, because it is not shown again.
    create(channel, name) {
      const clean = String(name || '').trim();
      if (!validName(clean)) {
        const e = new Error('bad name');
        e.code = 'bad_name';
        return Promise.reject(e);
      }
      return api.createHook(ws, { channel, name: clean });
    },
    revoke: (id) => api.revokeHook(ws, id),
  };
}
