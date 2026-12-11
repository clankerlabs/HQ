// src/app/Gateways.jsx -- a person in more than one team: which teams (gateways) there are, which of them
// this browser is signed in to, and ONE merged read of their boards and what waits on them.
//
// The list is the worker's (`GET /auth/gateways`, src/gateways.js): the app never holds a token, so "signed in"
// is the worker's word for "it holds a session for that team". One team, or a worker that lists none, is the
// app it always was: nothing here renders and nothing is polled. With two or more signed in, the roster
// (src/roster.js) reads every one of them, each through its OWN prefixed fetch, so each is asked with its
// own sign-in; the switcher, the inbox and the tab badge read that one snapshot.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@clankerlabs/common/ui';
import { createApi } from '@/api.js';
import * as platform from '@/platform.js';
import * as settingsModule from '@/settings.js';
import { GATEWAYS } from '@/copy.js';
import { HOME, gatewayPath, readGateways, scopedFetch, signInPath } from '@/gateways.js';
import { elsewhere, readRoster, rowsOf } from '@/roster.js';
import { useApp } from './AppContext.jsx';
import { Section } from './Screen.jsx';

const POLL_MS = 60000;
const ALONE = [{ id: HOME, label: '', home: true, signedIn: true }];

const Ctx = createContext({ gateways: ALONE, snapshot: null, apiFor: null });

const labelled = (list) => list.map((g) => ({ ...g, label: g.label || (g.home ? GATEWAYS.home : g.id) }));

/** One gateway's own api: every call is under its prefix, so it carries that gateway's session and no other. */
const apiOf = (id) => createApi({ fetch: scopedFetch(globalThis.fetch.bind(globalThis), id) });

export function GatewaysProvider({ children, enabled = true }) {
  const [gateways, setGateways] = useState(ALONE);
  const [snapshot, setSnapshot] = useState(null);
  const [raw] = useState(() => platform.install());
  const apis = useRef(new Map());
  const apiFor = useCallback((id) => {
    if (!apis.current.has(id)) apis.current.set(id, apiOf(id));
    return apis.current.get(id);
  }, []);

  // The list: asked once. Without a session of the home team it is refused, which is the one-team answer.
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await globalThis.fetch('/auth/gateways', { credentials: 'same-origin', headers: { accept: 'application/json' } });
        const list = res.ok ? readGateways(await res.json()) : ALONE;
        if (!cancelled) setGateways(labelled(list));
      } catch (e) {
        if (!cancelled) setGateways(ALONE);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  // The merged read: only with two or more teams signed in; kept fresh while the tab is looked at.
  const signed = useMemo(() => gateways.filter((g) => g.home || g.signedIn), [gateways]);
  const many = signed.length > 1;
  useEffect(() => {
    if (!enabled || !many) {
      setSnapshot(null);
      return undefined;
    }
    let cancelled = false;
    let timer = null;
    const read = async () => {
      const next = await readRoster({
        gateways: signed,
        apiFor,
        seenFor: (g, board, login) => settingsModule.loadSeen(settingsModule.scoped(raw.storage, login, g.id), board).catch(() => null),
      });
      if (!cancelled) setSnapshot(next);
    };
    const tick = () => {
      read().catch(() => {});
      timer = setTimeout(tick, POLL_MS);
    };
    const back = () => {
      if (document.visibilityState === 'visible') read().catch(() => {});
    };
    tick();
    document.addEventListener('visibilitychange', back);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', back);
    };
  }, [enabled, many, signed, apiFor, raw]);

  const value = useMemo(() => ({ gateways, snapshot, apiFor }), [gateways, snapshot, apiFor]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

const useGateways = () => useContext(Ctx);

/**
 * The merged view for the screen a person is on: whether rows name their team, this team's name, the boards of
 * the OTHER teams (this one's own are listed live) and what waits on me on any board but the open one.
 */
export function useMerged(openBoard) {
  const { gateway } = useApp();
  const { snapshot, gateways } = useGateways();
  const here = gateway || HOME;
  return useMemo(() => {
    const rows = rowsOf(snapshot);
    const tag = (gateways.find((g) => g.id === here) || {}).label || '';
    return {
      labelled: !!snapshot && snapshot.labelled,
      label: tag,
      others: rows.filter((r) => r.gateway !== here),
      items: elsewhere(snapshot, openBoard ? { gateway: here, board: openBoard } : null),
    };
  }, [snapshot, gateways, here, openBoard]);
}

/** Where a row of another team goes: its address inside that team. */
export const rowPath = (gateway, path) => gatewayPath(gateway, path);

/** You: the teams, which this browser is signed in to, and the way in or out of each. Only with more than one. */
export function GatewaysCard() {
  const { gateways, apiFor } = useGateways();
  const { gateway, go } = useApp();
  const here = gateway || HOME;
  if (gateways.length < 2) return null;
  const out = async (g) => {
    try {
      await apiFor(g.id).logout();
      globalThis.location.reload();
    } catch (e) {
      toast(GATEWAYS.signOutFailed);
    }
  };
  return (
    <Section title={GATEWAYS.title} testID="gateways">
      <p className="text-sm text-subtle-foreground">{GATEWAYS.body}</p>
      <ul className="flex flex-col divide-y divide-border border border-border">
        {gateways.map((g) => {
          const on = g.home || g.signedIn;
          return (
            <li key={g.id || 'home'} className="flex min-h-12 items-center gap-3 px-3 py-2" data-testid={`gateway-${g.id || 'home'}`} data-signed-in={on ? 'yes' : 'no'}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-semibold">{g.label}</span>
                <span className="text-xs text-muted-foreground">{on ? GATEWAYS.signedIn : GATEWAYS.signedOut}</span>
              </span>
              {on && g.id !== here ? (
                <Button size="sm" variant="outline" data-testid={`gateway-open-${g.id || 'home'}`} onClick={() => go(gatewayPath(g.id, '/'))}>
                  {GATEWAYS.open}
                </Button>
              ) : null}
              {on && !g.home ? (
                <Button size="sm" variant="outline" data-testid={`gateway-signout-${g.id}`} onClick={() => out(g)}>
                  {GATEWAYS.signOut}
                </Button>
              ) : null}
              {!on ? (
                <Button size="sm" data-testid={`gateway-signin-${g.id}`} onClick={() => globalThis.location.assign(signInPath(g.id, gatewayPath(g.id, '/')))}>
                  {GATEWAYS.signIn}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
