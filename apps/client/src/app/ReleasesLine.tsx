// src/app/ReleasesLine.tsx -- the release checks' line among the connectors: how they are, or the offer to turn them
// on. Its page is ReleaseChecks.tsx.

import { ChevronRight } from 'lucide-react';

import { Button } from '@clankerlabs/common/ui';
import type { ReleaseChecks as Checks } from '@/api.ts';
import { RELEASES } from '@/copy.ts';
import { releasesPath } from '@/places.ts';
import { releasesAt } from '@/releases.ts';
import { ago } from '@/view.ts';
import { useApp } from './AppContext.tsx';
import { useNow } from './hooks.ts';

const TICK_MS = 30_000;

export function ReleasesLine({ integration, checks, className }: { integration: string; checks: Checks; className: string }) {
  const { navigate } = useApp();
  const now = useNow(TICK_MS);
  const at = releasesAt(checks);
  const said = {
    off: RELEASES.offer,
    'sign-in': RELEASES.waits,
    start: RELEASES.notYet,
    stopped: checks.on ? RELEASES.stopped(checks.by) : '',
    looking: RELEASES.looking,
    on: checks.on && checks.checkedAt ? RELEASES.looked(ago(now, checks.checkedAt)) : RELEASES.notYet,
  }[at];
  const open = () => navigate(releasesPath(integration));
  return (
    <li className={className} data-testid="releases-line" data-is={at}>
      <div className="flex items-center gap-3">
        <button type="button" className="flex min-h-11 min-w-0 flex-1 items-center gap-3 text-left" onClick={open} data-testid="releases-open">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm font-medium">{RELEASES.title}</span>
            <span className="text-xs break-words text-subtle-foreground">{said}</span>
          </span>
          {at === 'off' ? null : <ChevronRight className="size-4 shrink-0 text-subtle-foreground" />}
        </button>
        {at === 'off' ? <Button size="sm" onClick={open} data-testid="releases-offer">{RELEASES.turnOn}</Button> : null}
      </div>
    </li>
  );
}
