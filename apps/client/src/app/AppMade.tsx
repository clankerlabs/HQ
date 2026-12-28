// src/app/AppMade.tsx -- the way back from GitHub after a manager had it make the team's app (TeamApp.tsx).

import { useEffect, useRef, useState } from 'react';
import { useSearch } from 'wouter';

import { StatePanel } from '@clankerlabs/common/ui';
import { APPS } from '@/copy.ts';
import { useApp } from './AppContext.tsx';
import { messageOf } from './hooks.ts';

/** `/account/<integration>/<connection>/app?code&state`: GitHub made the app. It is saved, then given its repositories there. */
export function AppMade({ integration, connection }: { integration: string; connection: string }) {
  const { api, navigate } = useApp();
  const query = useSearch();
  const taken = useRef(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (taken.current) return;
    taken.current = true; // the answer is good once
    const q = new URLSearchParams(query);
    api.appMade(integration, connection, q.get('code') ?? '', q.get('state') ?? '').then(
      ({ install }) => globalThis.location.replace(install),
      (e: unknown) => setError(messageOf(e)),
    );
  }, [api, connection, integration, query]);
  if (error === null) return <StatePanel busy title={APPS.madeSaving} testID="app-made" />;
  return <StatePanel tone="error" title={error} testID="app-made-failed" actions={[{ label: APPS.goBack, onPress: () => navigate(`/account/${integration}/${connection}`, { replace: true }) }]} />;
}
