// src/chat/AutomationAsk.tsx -- under an answer of MY agent that proposes to do something again and again: what, when, and
// Turn on. The agent only proposes: the tap makes it, with my own sign-in, on this device's clock (src/automation.ts).

import { useState } from 'react';

import { Button } from '@clankerlabs/common/ui';
import type { Automation } from '@/api.ts';
import { sameIn, whenOf, zoneHere, type Proposal } from '@/automation.ts';
import type { Message } from '@/chat-store.ts';
import { AUTOMATION } from '@/copy.ts';
import { youPath } from '@/places.ts';
import { useApp } from '@/app/AppContext.tsx';
import { Problem } from '@/app/Confirmed.tsx';
import { useRead } from '@/app/useRead.ts';
import { useSubmit } from '@/app/useSubmit.ts';
import { useChat } from './ChatProvider.tsx';

/** `m` is a finished answer of my agent's, in its own channel. */
export function AutomationAsk({ m, proposal }: { m: Message; proposal: Proposal }) {
  const { api, navigate } = useApp();
  const { board } = useChat();
  const read = useRead(board ? () => api.automations(board) : null, [api, board, m.id]);
  const [made, setMade] = useState<Automation | null>(null);
  const turning = useSubmit();
  if (!board || (!read.data && !read.error)) return null;
  const on = (made ?? sameIn(read.data ?? [], m.channel, proposal))?.on ?? false;
  const turnOn = () => turning.run(async () => setMade(await api.addAutomation(board, { channel: m.channel, ...proposal, zone: zoneHere() })));
  return (
    <div className="flex flex-col items-start gap-3 rounded-(--radius-panel) border border-border border-l-[3px] border-l-primary bg-card p-3" data-testid="automation-ask" data-on={on}>
      <span className="flex w-full min-w-0 flex-col gap-1">
        <span className="text-sm font-medium" data-testid="automation-when">{whenOf(proposal, zoneHere())}</span>
        <span className="text-sm break-words whitespace-pre-wrap text-body">{proposal.text}</span>
      </span>
      {on ? (
        <span className="flex w-full items-center gap-3 text-sm">
          <span data-testid="automation-on">{AUTOMATION.isOn}</span>
          <button type="button" className="link-action ml-auto" onClick={() => navigate(youPath('automations'))} data-testid="automation-list">{AUTOMATION.seeAll}</button>
        </span>
      ) : (
        <Button className="max-sm:w-full" disabled={turning.busy} onClick={turnOn} data-testid="automation-turn-on">{AUTOMATION.turnOn}</Button>
      )}
      <Problem text={turning.error} testID="automation-problem" />
    </div>
  );
}
