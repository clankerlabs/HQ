// src/incoming.ts -- apps that post into a channel: the app's side of gateway's
// incoming hooks. A hook is a name, a channel and a secret address. Whatever is
// sent to that address becomes a message in the channel, from the hook. The
// address shows ONCE, in the answer that makes the hook; after that only its name,
// its channel and when it was last used are kept in view. A person makes them (the
// one who may post in the channel) and takes back their own.
//
// Hooks post to the workspace's own board only, so a screen asks `applies` before it
// offers them. Plain TypeScript, no React, an injected api (incoming.test.ts).

import type { Api, Hook } from './api.ts';

/** The calls of the board's api this module makes. */
export type IncomingApi = Pick<Api, 'hooks' | 'createHook' | 'revokeHook'>;

/** A refusal made here, before anything is sent. */
interface NameError extends Error {
  code?: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,59}$/;
// The most one channel may have (gateway's HOOKS_PER_CHANNEL), so the form can say so before asking.
export const PER_CHANNEL = 20;

/** Does a hook name pass the gateway's rule: letters, digits, spaces, - and _, up to 60? */
export const validName = (text: unknown): boolean => NAME.test(String(text || '').trim());

/** Hooks post to the workspace's own board and no other. */
export const applies = (board: string | null | undefined, defaultBoard: string | null | undefined): boolean => !!board && board === defaultBoard;

/** Mine in one channel, oldest first. */
export function hooksFor(hooks: readonly Hook[] | null | undefined, channel: string): Hook[] {
  return (hooks || [])
    .filter((h) => h.channel === channel)
    .sort((a, b) => (Date.parse(a.createdAt ?? '') || 0) - (Date.parse(b.createdAt ?? '') || 0));
}

/** The calls of the screen over one workspace. */
export function createIncoming({ api, ws }: { readonly api: IncomingApi; readonly ws: string }) {
  return {
    async list(channel: string): Promise<Hook[]> {
      const r = await api.hooks(ws);
      return hooksFor(r && r.hooks, channel);
    },
    // Answers the hook with its `url`: show it once, and copy it, because it is not shown again.
    create(channel: string, name: string | null | undefined) {
      const clean = String(name || '').trim();
      if (!validName(clean)) {
        const e: NameError = new Error('bad name');
        e.code = 'bad_name';
        return Promise.reject(e);
      }
      return api.createHook(ws, { channel, name: clean });
    },
    revoke: (id: string) => api.revokeHook(ws, id),
  };
}
