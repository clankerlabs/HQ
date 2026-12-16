// src/app/Gate.tsx -- what a board shows before (and instead of) itself: the
// session refused, no workspace, or the first read pending or failing.  One
// place, so the screens only render data.

import type { ReactNode } from 'react';

import { useApp } from './AppContext.tsx';
import { useChat } from '@/chat/ChatProvider.tsx';
import { StatePanel } from '@clankerlabs/common/ui';
import { SERVER } from '@/copy.ts';

function Loading({ title = SERVER.loading }: { title?: string }) {
  return <StatePanel testID="loading" busy title={title} />;
}

interface FatalProps {
  error?: string | null;
  denied?: boolean;
}

function Fatal({ error, denied }: FatalProps) {
  const { retry, navigate } = useApp();
  return (
    <StatePanel
      testID="fatal"
      tone="error"
      title={denied ? SERVER.accessDeniedTitle : SERVER.fatalTitle}
      detail={error}
      body={denied ? null : SERVER.fatalBody}
      actions={[
        { label: SERVER.retry, onPress: retry, variant: 'default', testID: 'retry' },
        { label: SERVER.openSettings, onPress: () => navigate('/settings') },
      ]}
    />
  );
}

/**
 * Renders `children` once the boards and this board's channels have been read;
 * until then, the state that explains why not.  After that a failing connection
 * is a banner in the channel, never a blank screen.
 */
export function ChatGate({ children }: { children?: ReactNode }) {
  const { session, workspace, config } = useApp();
  const { live, ready, loadError } = useChat();
  if (session && session.state === 'error') return <Fatal error={session.error} denied={session.denied} />;
  if (!config) return <Loading />;
  if (!workspace) return <Fatal error={config.error || SERVER.noWorkspace} />;
  if (!ready) {
    if (live.fatal) return <Fatal error={live.error} denied={live.httpStatus === 403} />;
    if (loadError) return <Fatal error={loadError} />;
    return <Loading />;
  }
  return children;
}
