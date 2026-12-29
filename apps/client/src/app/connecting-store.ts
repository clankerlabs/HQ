// src/app/connecting-store.ts -- the browser's own storage for what src/connecting.ts keeps, and connecting an account
// from wherever a person presses Connect.

import { useCallback, useEffect, useRef } from 'react';

import type { AccountNeed, IntegrationApp } from '@/api.ts';
import { keep, type Kept } from '@/connecting.ts';
import { useApp } from './AppContext.tsx';
import { useSubmit } from './useSubmit.ts';

export const accountPath = (integration: string, connection: string): string => `/account/${encodeURIComponent(integration)}/${encodeURIComponent(connection)}`;

/** This tab's storage, or nothing in a browser that refuses it. */
export const tabStorage = (): Storage | null => {
  try {
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
};
export const remember = (connection: string, more: Kept) => keep(tabStorage(), connection, more);

/** Goes on by itself, once, where the press before this one was for it (`goesOn` in src/connecting.ts). */
export function useGoesOn(connection: string, on: boolean, go: () => unknown) {
  const gone = useRef(false);
  useEffect(() => {
    if (!on || gone.current) return;
    gone.current = true;
    remember(connection, { go: undefined });
    go();
  });
}

/** Starts connecting the account an app needs, and goes on to the service through the page that finishes it (AccountPage.tsx). */
export function useConnect(integration: string) {
  const { api, navigate } = useApp();
  const { run, busy, error } = useSubmit();
  const connect = useCallback(
    (app: IntegrationApp['id'], requirement: AccountNeed['requirement'], options: { back?: string | undefined; page?: string | undefined; replace?: boolean } = {}) =>
      run(async () => {
        const begun = await api.connectAccount(integration, app, requirement);
        remember(begun.id, { go: 'sign-in', ...(options.back ? { back: options.back } : {}), ...(options.page ? { page: options.page } : {}) });
        navigate(accountPath(integration, begun.id), { replace: options.replace === true });
      }),
    [api, integration, navigate, run],
  );
  return { connect, busy, error };
}
