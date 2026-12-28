// src/app/AccountPage.tsx -- connecting an account at an address of its own: the link an agent gives when an app
// needs one, and where a sign-in at a service ends (AccountReturn.tsx).

import { ExternalLink } from 'lucide-react';
import { useSearch } from 'wouter';

import { Button } from '@clankerlabs/common/ui';
import { APPS } from '@/copy.ts';
import { AccountForm } from './AccountForm.tsx';
import { useApp } from './AppContext.tsx';
import { Problem } from './Confirmed.tsx';
import { messageOf } from './hooks.ts';
import { Page, Screen, Unread } from './Screen.tsx';
import { useRead } from './useRead.ts';

/** `/account/<integration>/<connection>`: what is left to do for it, or that it is done. `?again`: it did not take. */
export function AccountPage({ integration, connection }: { integration: string; connection: string }) {
  const { api, navigate } = useApp();
  const read = useRead(() => api.accountConnection(integration, connection), [api, integration, connection]);
  const again = new URLSearchParams(useSearch()).has('again');
  const at = read.data;
  const settings = <Button className="self-start" onClick={() => navigate('/settings')} data-testid="account-settings">{at?.status === 'completed' ? APPS.finish : APPS.toSettings}</Button>;
  return (
    <Screen title={at ? APPS.connectApp(at.app) : APPS.accountTitle} back="/settings" testID="account-screen">
      {at === null ? (
        read.error ? (
          <Page narrow>
            <Problem text={messageOf(read.error)} testID="account-page-problem" />
            {settings}
          </Page>
        ) : (
          <Unread read={read} />
        )
      ) : (
        <Page narrow>
          {at.status === 'completed' ? <p className="text-sm" role="status" data-testid="account-connected">{APPS.done(at.app)}</p> : null}
          {at.status === 'expired' ? <Problem text={APPS.expired} testID="account-page-problem" /> : null}
          {at.status !== 'pending' ? settings : null}
          {at.status === 'pending' && again ? <Problem text={APPS.notTaken} testID="account-again" /> : null}
          {at.status === 'pending' && at.methods ? <AccountForm name={integration} connection={at} onConnected={read.again} /> : null}
          {at.status === 'pending' && at.url ? (
            <Button asChild className="self-start">
              <a href={at.url} target="_blank" rel="noopener noreferrer">
                {APPS.openPage(at.app)}
                <ExternalLink />
              </a>
            </Button>
          ) : null}
        </Page>
      )}
    </Screen>
  );
}
