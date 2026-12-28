// src/app/Screen.tsx -- the frame every full-page screen shares (Inbox,
// Work, Agents, Search, Settings): the header with its
// back arrow, the not-ready-yet states, and the readable column.
//
// The back arrow is the layout's decision, not the screen's: on a phone a
// screen replaces the conversation list, so it shows the way back (`back`,
// the list by default); on a wide screen the list is already beside it. The front
// of a place (Inbox, Work, Agents) passes `back={null}`: nothing is behind it.

import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';

import { Button } from '@clankerlabs/common/ui';
import { cn } from '@clankerlabs/common/ui';
import { CHAT } from '@/copy.ts';
import { useApp } from './AppContext.tsx';
import type { ReadSnapshot } from '@/read.machine.ts';
import { messageOf, useNarrow } from './hooks.ts';
import { StatePanel } from '@clankerlabs/common/ui';

interface ScreenHeaderProps {
  title: ReactNode;
  onBack: (() => void) | null;
  children?: ReactNode;
}

function ScreenHeader({ title, onBack, children }: ScreenHeaderProps) {
  return (
    <>
      <header className="flex min-h-14 shrink-0 items-center gap-2 px-2 pt-[env(safe-area-inset-top)] sm:px-4">
        {onBack ? (
          <Button variant="ghost" size="icon" onClick={onBack} aria-label={CHAT.back} data-testid="screen-back">
            <ArrowLeft className="size-5" />
          </Button>
        ) : null}
        <h1 className="label min-w-0 flex-1 truncate text-[length:var(--title-size,13px)]">{title}</h1>
        {children}
      </header>
      <div className="rule" />
    </>
  );
}

interface ScreenProps {
  title: ReactNode;
  /** The address the back arrow goes to on a phone; null for a tab root. */
  back?: string | null;
  /** Is it behind another screen that a wide window does not show beside it: the arrow is there at every width. */
  deep?: boolean;
  testID?: string;
  loading?: boolean;
  error?: string | null;
  actions?: ReactNode;
  children?: ReactNode;
}

/**
 * A screen. `loading` / `error` stand in for the body until it has
 * something to show (the error wins); `actions` sit at the header's right.
 */
export function Screen({ title, back = '/', deep = false, testID, loading = false, error = null, actions = null, children }: ScreenProps) {
  const { navigate } = useApp();
  const narrow = useNarrow();
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid={testID}>
      <ScreenHeader title={title} onBack={(narrow || deep) && back ? () => navigate(back) : null}>
        {actions}
      </ScreenHeader>
      {error ? <StatePanel tone="error" title={error} /> : loading ? <StatePanel busy title={CHAT.loading} /> : children}
    </div>
  );
}

/** The scrolling, readable column most screens put their sections in. */
export function Page({ children, narrow = false }: { children?: ReactNode; narrow?: boolean }) {
  return (
    <div className="flex-1 overflow-y-auto">
      <div className={cn('mx-auto flex w-full flex-col gap-6 p-4 pb-[max(2rem,env(safe-area-inset-bottom))]', narrow ? 'max-w-2xl' : 'max-w-3xl')}>{children}</div>
    </div>
  );
}

/** A full-width list (Inbox, Search, Activity) that scrolls under the header. */
export function List({ children, testID }: { children?: ReactNode; testID?: string }) {
  return (
    <ul className="flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]" data-testid={testID}>
      {children}
    </ul>
  );
}

export function Section({ title, children, testID }: { title: ReactNode; children?: ReactNode; testID?: string }) {
  return (
    <section className="flex flex-col gap-2" data-testid={testID}>
      <h2 className="eyebrow px-1">{title}</h2>
      <div className="flex flex-col gap-4 rounded-(--radius-panel) border border-border bg-card p-4">{children}</div>
    </section>
  );
}

export function KeyValue({ k, v, tone, testID }: { k: ReactNode; v: ReactNode; tone?: string; testID?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4" data-testid={testID}>
      <span className="label text-muted-foreground">{k}</span>
      <span className={cn('truncate font-mono text-xs', tone)}>{v}</span>
    </div>
  );
}

/** What stands where a read's data would be, until there is some: loading, or why not with a way to try again. */
export function Unread({ read, testID }: { read: ReadSnapshot<unknown> & { again: () => void }; testID?: string }) {
  if (read.state !== 'failed' && read.state !== 'missing') return <StatePanel busy title={CHAT.loading} testID={testID} />;
  return <StatePanel tone="error" title={CHAT.couldNotLoad} detail={messageOf(read.error)} testID={testID ? `${testID}-failed` : 'read-failed'} actions={[{ label: CHAT.tryAgain, onPress: read.again, testID: 'read-again' }]} />;
}

/** Said over what is shown when the last read of it failed. */
export function Stale({ again }: { again: () => void }) {
  return (
    <p className="flex shrink-0 items-center gap-3 border-b border-border border-l-[3px] border-l-warning bg-card px-4 py-2 text-xs text-warning" role="status" data-testid="stale">
      {CHAT.outOfDate}
      <button type="button" className="link-action ml-auto" onClick={again}>{CHAT.tryAgain}</button>
    </p>
  );
}
