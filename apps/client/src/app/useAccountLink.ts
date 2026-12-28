// src/app/useAccountLink.ts -- connecting an account at an integration, on its machine
// (src/account-link.machine.ts): the form to finish it with, or the integration's page and whether the person has.

import { useCallback, useEffect, useState } from 'react';

import { accountLink, unanswered, type AccountLinkState } from '@/account-link.machine.ts';
import type { AccountConnection } from '@/api.ts';
import { useApp } from './AppContext.tsx';
import { messageOf } from './hooks.ts';
import { useMachine } from './useMachine.ts';

const ASK_EVERY_MS = 3000;

/** The page of a connection that was started, and the id it is asked about by. */
interface Page {
  id: string;
  url: string;
}

interface AccountLink {
  state: AccountLinkState;
  /** Where the person finishes; there in `waiting` only. */
  url: string | null;
  /** Why it did not start or end, in words; there in `failed` only. */
  error: string | null;
  /** What the person fills in here; there in `filling` only. */
  form: AccountConnection | null;
  start(app: string, requirement: string): Promise<void>;
  /** The form took. */
  given(): void;
}

export function useAccountLink(integration: string): AccountLink {
  const { api } = useApp();
  const [state, send] = useMachine(accountLink);
  const [page, setPage] = useState<Page | null>(null);
  const [form, setForm] = useState<AccountConnection | null>(null);
  const [why, setWhy] = useState('');

  const start = useCallback(
    async (app: string, requirement: string) => {
      if (!send('start').ok) return;
      try {
        const begun = await api.connectAccount(integration, app, requirement);
        if (begun.status === 'pending' && begun.methods) {
          setForm(begun);
          send('form');
          return;
        }
        if (begun.url) setPage({ id: begun.id, url: begun.url });
        send(begun.status);
      } catch (e) {
        setWhy(messageOf(e));
        send('refused');
      }
    },
    [api, integration, send],
  );
  const given = useCallback(() => void send('completed'), [send]);

  // While the person is at that page: asked every few seconds, and at once when they come back to this one.
  const waiting = state === 'waiting' && page ? page.id : null;
  useEffect(() => {
    if (waiting === null) return undefined;
    let live = true;
    let out = false;
    const ask = async () => {
      if (out || document.visibilityState !== 'visible') return;
      out = true;
      let news: AccountConnection['status'] | 'unread' | 'refused';
      try {
        news = (await api.accountConnection(integration, waiting)).status;
      } catch (e) {
        news = unanswered(e);
        if (live) setWhy(messageOf(e));
      }
      out = false;
      if (live) send(news);
    };
    const timer = setInterval(ask, ASK_EVERY_MS);
    document.addEventListener('visibilitychange', ask);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', ask);
    };
  }, [api, integration, send, waiting]);

  return { state, url: state === 'waiting' && page ? page.url : null, form: state === 'filling' ? form : null, error: state === 'failed' ? why : null, start, given };
}
