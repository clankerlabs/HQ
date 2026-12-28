// src/app/AccountReturn.tsx -- where a service sends the browser back to after the person signed in there.

import { useEffect, useRef, useState } from 'react';
import { useSearch } from 'wouter';

import { StatePanel } from '@clankerlabs/common/ui';
import { APPS } from '@/copy.ts';
import { useApp } from './AppContext.tsx';
import { messageOf } from './hooks.ts';

/** `/account/return?<the service's answer>`: taken once, then the connection's own address says how it went. */
export function AccountReturn() {
  const { api, navigate } = useApp();
  const query = useSearch();
  const taken = useRef(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (taken.current) return;
    taken.current = true; // the answer is good once
    api.signInReturned(query).then(
      ({ connected, integration, connection }) => navigate(integration ? `/account/${integration}/${connection}${connected ? '' : '?again'}` : '/settings', { replace: true }),
      (e: unknown) => setError(messageOf(e)),
    );
  }, [api, navigate, query]);
  if (error === null) return <StatePanel busy title={APPS.returning} testID="account-returning" />;
  return <StatePanel tone="error" title={error} testID="account-return-failed" actions={[{ label: APPS.toSettings, onPress: () => navigate('/settings', { replace: true }) }]} />;
}
